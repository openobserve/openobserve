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

use std::{borrow::Cow, collections::HashMap};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use utoipa::ToSchema;

use super::{CallCoverage, ClaimScope, EvidenceLedger, Polarity, Strength, TimeWindow};
use crate::meta::{
    oncall::confidence::{
        CallLog, KEY_ARG_MAX_BYTES, SignalClass, ToolCallRecord, UnverifiedCitation, cut_bytes,
        is_prometheus_tool, signal_class,
    },
    sql::resolve_stream_names,
};

/// The tools whose query is SQL in `request_body.query.sql`.
const SQL_TOOLS: [&str; 4] = [
    "SearchSQL",
    "SearchAround",
    "ExtractPatterns",
    "SearchValues",
];
const GET_LATEST_TRACES: &str = "GetLatestTraces";
const PROMQL_INSTANT_QUERY: &str = "PrometheusQuery";

/// Where the MCP server puts a SQL result's grading summary, and where o2-ai's `_o2_meta` keeps it.
const EVIDENCE_KEY: &str = "_o2_evidence";
const META_KEY: &str = "_o2_meta";
const META_EVIDENCE_KEY: &str = "evidence";

/// Row fields whose text is a change's diff.
const CHANGE_DIFF_FIELDS: [&str; 2] = ["config_diff", "diff"];
/// Prefixes of a row field that holds a value before a change.
const OLD_VALUE_PREFIXES: [&str; 3] = ["previous_", "prev_", "old_"];
/// Prefixes of a row field that holds the value after a change, besides the bare field name.
const NEW_VALUE_PREFIXES: [&str; 2] = ["new_", "current_"];

/// What the web app needs to open the same query.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct EvidenceTarget {
    pub signal: SignalClass,
    #[serde(default)]
    pub streams: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sql: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub promql: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filter: Option<String>,
    /// Microseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_us: Option<i64>,
    /// Microseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_us: Option<i64>,
    /// The command of a shell or `cli_*` call, for "Copy query" only; no link is built from it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
}

/// One hypothesis' use of an evidence entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Citation {
    pub hypothesis_id: String,
    pub evidence_id: String,
    pub polarity: Polarity,
    pub strength: Strength,
    /// The agent's reading of the result; never shown as the result.
    pub observation: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_scope: Option<ClaimScope>,
}

/// One verified tool call that the ledger cites.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct EvidenceEntry {
    /// 1-based, in the order of first citation.
    pub number: u32,
    /// The agent's evidence ids that map to this entry.
    pub ids: Vec<String>,
    pub call_id: String,
    pub kind: String,
    pub target: SignalClass,
    /// The web app builds the link from it.
    pub link: EvidenceTarget,
    pub result_summary: String,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage: Option<CallCoverage>,
    /// At least one citation is decisive and the call's signal counts toward the band. A context
    /// call (incident details, topology, a code read) explains a mechanism but never decides one.
    pub decisive: bool,
    pub citations: Vec<Citation>,
}

/// What grading reads from a SQL result, kept beside a spill pointer that drops the rows.
#[derive(Debug, Default, Deserialize)]
struct EvidenceSummary {
    #[serde(default)]
    observed: Option<TimeWindow>,
    #[serde(default)]
    change_rows: Option<String>,
    /// The server cut or left out change rows to fit its budget; the kept ones still count.
    #[serde(default)]
    truncated: bool,
}

/// A result's rows; `lossy` when a text table dropped whether a number cell was text.
struct Rows {
    rows: Vec<Map<String, Value>>,
    lossy: bool,
}

impl Rows {
    fn typed(rows: Vec<Map<String, Value>>) -> Self {
        Self { rows, lossy: false }
    }
}

/// The data timestamps found so far inside the queried range `start..=end`.
struct ObservedTimes {
    start: i64,
    end: i64,
    window: Option<TimeWindow>,
}

impl ObservedTimes {
    fn add(&mut self, micros: Option<i64>) {
        let Some(t) = micros.filter(|t| (self.start..=self.end).contains(t)) else {
            return;
        };
        self.window = Some(match self.window {
            Some(w) => TimeWindow {
                start: w.start.min(t),
                end: w.end.max(t),
            },
            None => TimeWindow { start: t, end: t },
        });
    }

    fn walk(&mut self, value: &Value) {
        match value {
            Value::Array(items) => items.iter().for_each(|v| self.walk(v)),
            Value::Object(map) => map.values().for_each(|v| self.walk(v)),
            Value::Number(n) => self.add(n.as_f64().and_then(epoch_micros)),
            Value::String(s) => self.add(text_micros(s)),
            _ => {}
        }
    }

    /// A `data` block of an unknown format, read cell by cell as a table's would be.
    fn cells(&mut self, data: &str) {
        for cell in data.split(['\n', '|', ',', '"']) {
            self.add(text_micros(cell));
        }
    }
}

/// Stream, time range and query of one call, from its unwrapped input.
pub fn evidence_target(tool: &str, input: &Value) -> EvidenceTarget {
    let mut target = EvidenceTarget {
        // The ledger replaces it with the toolset-aware class, which needs the org's
        // `tool_classes`.
        signal: signal_class(tool, input),
        streams: Vec::new(),
        sql: None,
        promql: None,
        filter: None,
        start_us: None,
        end_us: None,
        command: None,
    };
    if is_sql_tool(tool) {
        let query = input.pointer("/request_body/query");
        target.sql = non_empty_str(query.and_then(|q| q.get("sql")));
        target.streams = target
            .sql
            .as_deref()
            .and_then(|sql| resolve_stream_names(sql).ok())
            .unwrap_or_default();
        target.start_us = as_i64(query.and_then(|q| q.get("start_time")));
        target.end_us = as_i64(query.and_then(|q| q.get("end_time")));
    } else if is_prometheus_tool(tool) {
        target.promql = non_empty_str(input.get("query"))
            .or_else(|| non_empty_str(input.pointer("/request_body/query")));
        if tool == PROMQL_INSTANT_QUERY {
            target.start_us = prometheus_time_us(input.get("time"));
            target.end_us = target.start_us;
        } else {
            target.start_us = prometheus_time_us(input.get("start"));
            target.end_us = prometheus_time_us(input.get("end"));
        }
    } else if tool == GET_LATEST_TRACES {
        target.streams = non_empty_str(input.get("stream_name"))
            .into_iter()
            .collect();
        target.start_us = as_i64(input.get("start_time"));
        target.end_us = as_i64(input.get("end_time"));
        target.filter = non_empty_str(input.get("filter"));
    } else {
        // Shell, `cli_*` and any other tool whose key argument is its command.
        target.command =
            non_empty_str(input.get("command")).or_else(|| non_empty_str(input.get("cmd")));
    }
    target
}

/// A shell or `cli_*` call's exit code: bash's `metadata.exit`, else a CLI result's `return_code`.
pub fn exit_code(tool: &str, metadata: Option<&Value>, body: &Value) -> Option<i64> {
    if !is_shell_tool(tool) {
        return None;
    }
    metadata
        .and_then(|m| m.get("exit"))
        .or_else(|| body.get("return_code"))
        .and_then(Value::as_i64)
}

pub fn summarize_result(tool: &str, output: &Value) -> (String, Option<u64>) {
    if is_shell_tool(tool) {
        return shell_summary(tool, output);
    }
    let body = decode_output(output);
    let specific = if is_prometheus_tool(tool) {
        prometheus_summary(&body)
    } else if tool == GET_LATEST_TRACES {
        traces_summary(&body)
    } else if let Some(patterns) = patterns_summary(&body) {
        Some(patterns)
    } else if is_sql_tool(tool) {
        sql_summary(&body)
    } else {
        None
    };
    specific.unwrap_or_else(|| {
        let size = match body.as_ref() {
            Value::String(s) => s.len(),
            other => other.to_string().len(),
        };
        (format!("OK · {}", byte_size(size)), None)
    })
}

/// The SQL result rows that record a change, as JSON lines cut to 4 KB; `None` when no row does.
/// The server's typed summary decides when present, since a text table loses cell types.
pub fn change_rows(tool: &str, output: &Value) -> Option<String> {
    if !is_sql_tool(tool) {
        return None;
    }
    let body = decode_output(output);
    // A dropped summary held change rows the text cannot be trusted to show: unknown, not none.
    if summary_dropped(&body) {
        return None;
    }
    match summary_of(&body) {
        Some(summary) => match summary.change_rows.filter(|rows| !rows.is_empty()) {
            Some(rows) => Some(rows),
            // A cut summary that kept no row is no answer, so the rows decide as without one.
            None if summary.truncated => change_lines(&body),
            None => None,
        },
        None => change_lines(&body),
    }
}

/// Span (µs) of the in-range data timestamps a successful result shows; `None` without a range or
/// times.
pub fn observed_window(tool: &str, output: &Value, target: &EvidenceTarget) -> Option<TimeWindow> {
    let (Some(start), Some(end)) = (target.start_us, target.end_us) else {
        return None;
    };
    let body = decode_output(output);
    let mut seen = ObservedTimes {
        start,
        end,
        window: None,
    };
    if is_prometheus_tool(tool) {
        if let Some(result) = body.pointer("/data/result").or_else(|| body.get("result")) {
            seen.walk(result);
        }
    } else if tool == GET_LATEST_TRACES || is_sql_tool(tool) {
        if let Some(patterns) = body.get("patterns") {
            seen.walk(patterns);
        }
        match result_rows(&body) {
            Some(rows) => rows
                .rows
                .iter()
                .flat_map(Map::values)
                .for_each(|v| seen.walk(v)),
            None => {
                if let Some(data) = body.get("data").and_then(Value::as_str) {
                    seen.cells(data);
                }
            }
        }
    }
    seen.window.or_else(|| {
        let window = summary_of(&body).filter(|_| is_sql_tool(tool))?.observed?;
        ((start..=end).contains(&window.start) && (start..=end).contains(&window.end))
            .then_some(window)
    })
}

/// The kind label of an entry, from the tool that ran (an `execute` call's one inner tool).
pub fn evidence_kind(record: &ToolCallRecord) -> String {
    let tool = record.class_tool();
    if is_sql_tool(tool) {
        return "SQL".to_string();
    }
    if is_prometheus_tool(tool) {
        return "PromQL".to_string();
    }
    if tool == GET_LATEST_TRACES {
        return "Traces".to_string();
    }
    if tool.starts_with("cli_") {
        return "CLI".to_string();
    }
    if is_shell_tool(tool) {
        if command_words(&record.key_arg).any(|w| w == "gh") {
            return "GitHub".to_string();
        }
        if command_words(&record.key_arg).any(|w| w == "git") {
            return "Git".to_string();
        }
    }
    tool.to_string()
}

pub fn build_evidence(
    ledger: Option<&EvidenceLedger>,
    tool_log: &[ToolCallRecord],
) -> (Vec<EvidenceEntry>, Vec<UnverifiedCitation>) {
    struct Acc<'a> {
        record: &'a ToolCallRecord,
        first_cited_seq: i64,
        ids: Vec<(i64, String)>,
        citations: Vec<Citation>,
    }

    let calls = CallLog::new(tool_log);
    let mut accs: Vec<Acc<'_>> = Vec::new();
    let mut by_call: HashMap<&str, usize> = HashMap::new();
    let mut unverified = Vec::new();
    for h in ledger.map(|l| l.hypotheses.as_slice()).unwrap_or_default() {
        for item in &h.evidence {
            let record = match calls.verify(item) {
                Ok(record) => record,
                Err(reason) => {
                    unverified.push(UnverifiedCitation::of(&h.id, item, reason));
                    continue;
                }
            };
            let i = *by_call.entry(record.call_id.as_str()).or_insert_with(|| {
                accs.push(Acc {
                    record,
                    first_cited_seq: item.first_cited_seq,
                    ids: Vec::new(),
                    citations: Vec::new(),
                });
                accs.len() - 1
            });
            let acc = &mut accs[i];
            acc.first_cited_seq = acc.first_cited_seq.min(item.first_cited_seq);
            if !acc.ids.iter().any(|(_, id)| *id == item.id) {
                acc.ids.push((item.first_cited_seq, item.id.clone()));
            }
            acc.citations.push(Citation {
                hypothesis_id: h.id.clone(),
                evidence_id: item.id.clone(),
                polarity: item.polarity,
                strength: item.strength,
                observation: item.observation.clone(),
                claim_scope: item.claim_scope.clone(),
            });
        }
    }

    accs.sort_by(|a, b| {
        (a.first_cited_seq, a.record.started_at_us, &a.record.call_id).cmp(&(
            b.first_cited_seq,
            b.record.started_at_us,
            &b.record.call_id,
        ))
    });
    let entries = accs
        .into_iter()
        .zip(1u32..)
        .map(|(mut acc, number)| {
            acc.ids.sort_by_key(|(seq, _)| *seq);
            EvidenceEntry {
                number,
                ids: acc.ids.into_iter().map(|(_, id)| id).collect(),
                call_id: acc.record.call_id.clone(),
                kind: evidence_kind(acc.record),
                target: acc.record.signal,
                link: acc.record.target.clone(),
                result_summary: acc.record.result_summary.clone(),
                duration_ms: acc.record.duration_ms,
                coverage: acc.record.coverage.clone(),
                decisive: acc.record.signal.counts()
                    && acc
                        .citations
                        .iter()
                        .any(|c| c.strength == Strength::Decisive),
                citations: acc.citations,
            }
        })
        .collect();
    (entries, unverified)
}

fn is_sql_tool(tool: &str) -> bool {
    SQL_TOOLS.contains(&tool)
}

fn is_shell_tool(tool: &str) -> bool {
    matches!(tool, "bash" | "shell") || tool.starts_with("cli_")
}

fn non_empty_str(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
}

/// An integer, or a string that holds one.
fn as_i64(v: Option<&Value>) -> Option<i64> {
    match v? {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

/// A Prometheus time (RFC 3339 or epoch; a number's unit is read by magnitude, as PromQL does) in
/// µs.
fn prometheus_time_us(v: Option<&Value>) -> Option<i64> {
    match v? {
        Value::Number(n) => n.as_f64().and_then(epoch_micros),
        Value::String(s) => {
            let s = s.trim();
            match s.parse::<f64>() {
                Ok(n) => epoch_micros(n),
                Err(_) => chrono::DateTime::parse_from_rfc3339(s)
                    .ok()
                    .map(|t| t.timestamp_micros()),
            }
        }
        _ => None,
    }
}

fn decode_output(output: &Value) -> Cow<'_, Value> {
    match output {
        Value::String(s) => match serde_json::from_str::<Value>(s) {
            Ok(v @ (Value::Object(_) | Value::Array(_))) => Cow::Owned(v),
            _ => Cow::Borrowed(output),
        },
        Value::Object(map) => match map.get("output").and_then(Value::as_str) {
            Some(text) => match serde_json::from_str::<Value>(text) {
                Ok(v @ (Value::Object(_) | Value::Array(_))) => Cow::Owned(v),
                _ => Cow::Borrowed(output),
            },
            None => Cow::Borrowed(output),
        },
        _ => Cow::Borrowed(output),
    }
}

fn plural(n: u64, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

fn byte_size(bytes: usize) -> String {
    const KB: f64 = 1024.0;
    let b = bytes as f64;
    if b < KB {
        format!("{bytes} B")
    } else if b < KB * KB {
        format!("{:.1} KB", b / KB)
    } else {
        format!("{:.1} MB", b / (KB * KB))
    }
}

/// How a SQL result's text `data` is laid out, from its `format`, else guessed from the text.
fn text_format<'a>(body: &'a Value, data: &str) -> Option<&'a str> {
    match body.get("format").and_then(Value::as_str) {
        Some("md_table" | "markdown" | "md") => Some("md_table"),
        Some(format @ ("csv" | "ndjson")) => Some(format),
        Some(_) => None,
        None if data.trim_start().starts_with('|') => Some("md_table"),
        None => Some("csv"),
    }
}

/// A SQL result's rows: its `hits`, else its text `data` decoded; `None` for an unreadable format.
fn result_rows(body: &Value) -> Option<Rows> {
    let hits = body.get("hits").and_then(Value::as_array);
    if let Some(hits) = hits.filter(|h| !h.is_empty()) {
        return Some(Rows::typed(
            hits.iter().filter_map(|h| h.as_object().cloned()).collect(),
        ));
    }
    let Some(data) = body.get("data").and_then(Value::as_str) else {
        return hits.map(|_| Rows::typed(Vec::new()));
    };
    if data.is_empty() {
        return Some(Rows::typed(Vec::new()));
    }
    let columns: Vec<String> = body
        .get("columns")
        .and_then(Value::as_array)
        .map(|c| {
            c.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    // The renderer escapes newlines inside cells, so a literal LF always ends a record.
    let rows = match text_format(body, data)? {
        "md_table" => Rows {
            rows: md_table_rows(data, &columns),
            lossy: true,
        },
        "ndjson" => Rows::typed(
            data.split('\n')
                .filter_map(|line| serde_json::from_str::<Map<String, Value>>(line).ok())
                .collect(),
        ),
        _ => Rows::typed(csv_table_rows(data, &columns)),
    };
    Some(rows)
}

/// A headerless table is keyed by `columns`; a table with a header row reads it from that row.
fn csv_table_rows(data: &str, columns: &[String]) -> Vec<Map<String, Value>> {
    let mut lines = data.split('\n').peekable();
    let names = |cells: Vec<(String, bool)>| cells.into_iter().map(|(c, _)| c).collect::<Vec<_>>();
    let first = lines.peek().map(|line| names(csv_cells(line)));
    let header = match first {
        Some(first) if columns.is_empty() || first == columns => {
            lines.next();
            first
        }
        _ => columns.to_vec(),
    };
    lines
        .map(|line| {
            let cells = csv_cells(line)
                .into_iter()
                .map(|(cell, quoted)| (cell, !quoted));
            row_of(&header, cells)
        })
        .collect()
}

/// One CSV record's cells with standard quoting; a quoted cell is text whatever it looks like.
fn csv_cells(line: &str) -> Vec<(String, bool)> {
    let mut cells = Vec::new();
    let mut cell = String::new();
    let (mut quoted, mut was_quoted) = (false, false);
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '"' if quoted && chars.peek() == Some(&'"') => {
                cell.push('"');
                chars.next();
            }
            '"' if quoted => quoted = false,
            '"' if cell.is_empty() => (quoted, was_quoted) = (true, true),
            ',' if !quoted => {
                cells.push((std::mem::take(&mut cell), std::mem::take(&mut was_quoted)))
            }
            c => cell.push(c),
        }
    }
    cells.push((cell, was_quoted));
    cells
}

/// Table lines minus the one `|---|` separator under the header; a later dash row is data.
fn md_table_rows(data: &str, columns: &[String]) -> Vec<Map<String, Value>> {
    let is_separator = |line: &str| {
        line.contains('-')
            && line
                .chars()
                .all(|c| matches!(c, '|' | '-' | ':' | ' ' | '\t'))
    };
    let mut lines = data
        .split('\n')
        .filter(|l| l.trim_start().starts_with('|'))
        .peekable();
    let first = lines.peek().map(|line| md_cells(line));
    let header = match first {
        Some(first) if columns.is_empty() || first == columns => {
            lines.next();
            lines.next_if(|line| is_separator(line.trim()));
            first
        }
        _ => columns.to_vec(),
    };
    lines
        .map(|line| row_of(&header, md_cells(line).into_iter().map(|c| (c, true))))
        .collect()
}

/// One markdown table line's cells: split on unescaped `|`, less the one space padding each side.
fn md_cells(line: &str) -> Vec<String> {
    let line = line.trim();
    let line = line.strip_prefix('|').unwrap_or(line);
    let line = line.strip_suffix('|').unwrap_or(line);
    let mut cells = Vec::new();
    let mut cell = String::new();
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\\' if chars.peek() == Some(&'|') => {
                cell.push('|');
                chars.next();
            }
            '|' => cells.push(std::mem::take(&mut cell)),
            c => cell.push(c),
        }
    }
    cells.push(cell);
    cells
        .into_iter()
        .map(|c| {
            let c = c.strip_prefix(' ').unwrap_or(&c);
            c.strip_suffix(' ').unwrap_or(c).to_string()
        })
        .collect()
}

/// A row keyed by `header`; an empty cell is an absent field, as a null one is in `hits`.
fn row_of(header: &[String], cells: impl Iterator<Item = (String, bool)>) -> Map<String, Value> {
    header
        .iter()
        .zip(cells)
        .filter(|(_, (cell, _))| !cell.is_empty())
        .map(|(column, (cell, typed))| (column.clone(), typed_cell(cell, typed)))
        .collect()
}

/// A number or boolean cell as that JSON value, so it reads as the same cell in `hits` would.
fn typed_cell(cell: String, typed: bool) -> Value {
    match serde_json::from_str::<Value>(&cell) {
        Ok(v @ (Value::Number(_) | Value::Bool(_))) if typed => v,
        _ => Value::String(cell),
    }
}

fn sql_summary(body: &Value) -> Option<(String, Option<u64>)> {
    let rows = match body.get("hits").and_then(Value::as_array) {
        Some(h) if !h.is_empty() => h.len() as u64,
        _ => result_rows(body)?.rows.len() as u64,
    };
    let mut summary = plural(rows, "row", "rows");
    if let Some(total) = body.get("total").and_then(Value::as_u64)
        && total > rows
    {
        summary.push_str(&format!(" · {total} total"));
    }
    if let Some(took) = body.get("took").and_then(Value::as_u64) {
        summary.push_str(&format!(" · took {took} ms"));
    }
    Some((summary, Some(rows)))
}

/// An output with a `patterns` array (ExtractPatterns).
fn patterns_summary(body: &Value) -> Option<(String, Option<u64>)> {
    let patterns = body.get("patterns")?.as_array()?.len() as u64;
    Some((plural(patterns, "pattern", "patterns"), Some(patterns)))
}

fn prometheus_summary(body: &Value) -> Option<(String, Option<u64>)> {
    let result = body
        .pointer("/data/result")
        .or_else(|| body.get("result"))?;
    let result_type = body
        .pointer("/data/resultType")
        .or_else(|| body.get("resultType"))
        .and_then(Value::as_str);
    // A scalar or string result is one `[time, "value"]` pair, not a list of series.
    if matches!(result_type, Some("scalar" | "string"))
        || result
            .as_array()
            .is_some_and(|r| r.len() == 2 && !r[0].is_object() && !r[1].is_object())
    {
        let value = match result.get(1) {
            Some(Value::String(s)) => s.clone(),
            Some(v) => v.to_string(),
            None => String::new(),
        };
        return Some((format!("scalar · {value}"), Some(1)));
    }
    let series = result.as_array()?;
    let points: u64 = series
        .iter()
        .map(|s| {
            let range = s
                .get("values")
                .and_then(Value::as_array)
                .map_or(0, |v| v.len() as u64);
            range + u64::from(s.get("value").is_some_and(Value::is_array))
        })
        .sum();
    let count = series.len() as u64;
    Some((
        format!("{count} series · {}", plural(points, "point", "points")),
        Some(count),
    ))
}

fn traces_summary(body: &Value) -> Option<(String, Option<u64>)> {
    let traces = body.get("hits")?.as_array()?.len() as u64;
    Some((plural(traces, "trace", "traces"), Some(traces)))
}

fn shell_summary(tool: &str, body: &Value) -> (String, Option<u64>) {
    let text = match body {
        Value::String(s) => s.as_str(),
        _ => body
            .get("output")
            .or_else(|| body.get("stdout"))
            .and_then(Value::as_str)
            .unwrap_or_default(),
    };
    let exit = exit_code(tool, body.get("metadata"), body).unwrap_or(0);
    let lines = text.lines().count() as u64;
    (
        format!("exit {exit} · {}", plural(lines, "line", "lines")),
        None,
    )
}

/// A positive epoch time in s, ms, µs or ns, told apart by magnitude, as microseconds.
fn epoch_micros(n: f64) -> Option<i64> {
    if !n.is_finite() || n <= 0.0 {
        return None;
    }
    let micros = if n >= 1e17 {
        n / 1e3
    } else if n >= 1e14 {
        n
    } else if n >= 1e11 {
        n * 1e3
    } else {
        n * 1e6
    };
    Some(micros as i64)
}

/// A text cell as an epoch time: a number, or a date such as `2026-04-24T17:35:07Z`.
fn text_micros(cell: &str) -> Option<i64> {
    let cell = cell.trim();
    if cell.is_empty() || cell.len() > 40 {
        return None;
    }
    if let Ok(n) = cell.parse::<f64>() {
        return epoch_micros(n);
    }
    if !cell.starts_with(|c: char| c.is_ascii_digit()) || !cell.contains('-') {
        return None;
    }
    crate::utils::time::parse_str_to_time(cell)
        .ok()
        .map(|t| t.timestamp_micros())
}

/// Text only, so a computed numeric delta such as `LAG(count) AS previous_count` is no change.
/// A `lossy` row lost its types in rendering, so a number there may have been text.
fn change_text<'a>(row: &'a Map<String, Value>, field: &str, lossy: bool) -> Option<Cow<'a, str>> {
    let text = match row.get(field)? {
        Value::String(s) => Cow::Borrowed(s.trim()),
        v @ (Value::Number(_) | Value::Bool(_)) if lossy => Cow::Owned(v.to_string()),
        _ => return None,
    };
    (!text.is_empty()).then_some(text)
}

/// A row with a diff, or a field's old value next to a different new value.
fn is_change_record(row: &Map<String, Value>, lossy: bool) -> bool {
    if CHANGE_DIFF_FIELDS
        .iter()
        .any(|f| change_text(row, f, lossy).is_some())
    {
        return true;
    }
    row.keys().any(|key| {
        let Some(old) = change_text(row, key, lossy) else {
            return false;
        };
        OLD_VALUE_PREFIXES
            .iter()
            .filter_map(|p| key.strip_prefix(p))
            .filter(|field| !field.is_empty())
            .any(|field| {
                std::iter::once(field.to_string())
                    .chain(NEW_VALUE_PREFIXES.iter().map(|p| format!("{p}{field}")))
                    .any(|new| change_text(row, &new, lossy).is_some_and(|new| new != old))
            })
    })
}

/// The change rows of a result body as JSON lines cut to 4 KB.
fn change_lines(body: &Value) -> Option<String> {
    let rows = result_rows(body)?;
    let lines: Vec<String> = rows
        .rows
        .into_iter()
        .filter(|row| is_change_record(row, rows.lossy))
        .map(|row| Value::Object(row).to_string())
        .collect();
    (!lines.is_empty()).then(|| cut_bytes(&lines.join("\n"), KEY_ARG_MAX_BYTES).to_string())
}

/// The grading summary a SQL result carries for when its rows are spilled out of the transcript.
fn summary_dropped(body: &Value) -> bool {
    let flagged = |v: &Value| {
        v.get(META_KEY)
            .and_then(|m| m.get("evidence_truncated"))
            .and_then(Value::as_bool)
            == Some(true)
    };
    if flagged(body) {
        return true;
    }
    body.as_str()
        .or_else(|| body.get("output").and_then(Value::as_str))
        .is_some_and(|text| {
            text.lines()
                .any(|line| serde_json::from_str::<Value>(line.trim()).is_ok_and(|v| flagged(&v)))
        })
}

fn summary_of(body: &Value) -> Option<EvidenceSummary> {
    let from = |v: &Value| {
        let summary = v
            .get(EVIDENCE_KEY)
            .or_else(|| v.get(META_KEY)?.get(META_EVIDENCE_KEY))?;
        serde_json::from_value::<EvidenceSummary>(summary.clone()).ok()
    };
    if let Some(summary) = from(body) {
        return Some(summary);
    }
    let text = body
        .as_str()
        .or_else(|| body.get("output").and_then(Value::as_str))?;
    text.lines()
        .find_map(|line| from(&serde_json::from_str::<Value>(line.trim()).ok()?))
}

/// The first word of each command in a shell line.
fn command_words(command: &str) -> impl Iterator<Item = &str> {
    command
        .split(['\n', ';', '|', '&'])
        .filter_map(|segment| segment.split_whitespace().next())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::meta::oncall::{
        confidence::UnverifiedReason,
        rca_run::fixtures::{BASH, PROM, SQL, cited, hyp, item, ledger_of, logs, prom, rec, shell},
    };

    /// `e2` on `h1` and `e7` on `h4` that both match `c9` merge into one entry.
    #[test]
    fn items_of_one_call_merge_into_one_entry() {
        let ledger = ledger_of(&[
            hyp(
                1,
                "h1",
                "root_cause",
                vec![item("e2", PROM, "rate(x[5m])", "supports", "decisive")],
            ),
            hyp(
                2,
                "h4",
                "ruled_out",
                vec![item("e7", PROM, "rate(x[5m]) ;", "rules_out", "supporting")],
            ),
        ]);
        let log = [prom("c9", "rate(x[5m])", 10)];
        let (entries, unverified) = build_evidence(ledger.as_ref(), &log);
        assert_eq!(unverified, vec![]);
        assert_eq!(entries.len(), 1);
        let e = &entries[0];
        assert_eq!(e.call_id, "c9");
        assert_eq!(e.ids, ["e2", "e7"]);
        assert_eq!(
            e.citations,
            vec![
                Citation {
                    hypothesis_id: "h1".into(),
                    evidence_id: "e2".into(),
                    polarity: Polarity::Supports,
                    strength: Strength::Decisive,
                    observation: "e2 obs".into(),
                    claim_scope: None,
                },
                Citation {
                    hypothesis_id: "h4".into(),
                    evidence_id: "e7".into(),
                    polarity: Polarity::RulesOut,
                    strength: Strength::Supporting,
                    observation: "e7 obs".into(),
                    claim_scope: None,
                },
            ]
        );
        // One id on two hypotheses is one entry with two citations too.
        let ledger = ledger_of(&[
            hyp(
                1,
                "h1",
                "root_cause",
                vec![item("e1", PROM, "q", "supports", "decisive")],
            ),
            hyp(
                2,
                "h2",
                "ruled_out",
                vec![item("e1", PROM, "q", "rules_out", "decisive")],
            ),
        ]);
        let (entries, _) = build_evidence(ledger.as_ref(), &[prom("c1", "q", 1)]);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].ids, ["e1"]);
        assert_eq!(entries[0].citations.len(), 2);
    }

    /// Numbers follow the first citation seq, not the call time.
    #[test]
    fn entries_are_numbered_by_first_citation() {
        let ledger = ledger_of(&[
            hyp(
                10,
                "h1",
                "testing",
                vec![item("e5", PROM, "late", "supports", "supporting")],
            ),
            hyp(
                14,
                "h2",
                "testing",
                vec![item("e1", PROM, "early", "supports", "supporting")],
            ),
        ]);
        let log = [prom("c1", "early", 1), prom("c2", "late", 50)];
        let (entries, _) = build_evidence(ledger.as_ref(), &log);
        let numbers: Vec<(u32, &str, &str)> = entries
            .iter()
            .map(|e| (e.number, e.ids[0].as_str(), e.call_id.as_str()))
            .collect();
        assert_eq!(numbers, [(1, "e5", "c2"), (2, "e1", "c1")]);
    }

    /// Kind and target come from the tool that ran.
    #[test]
    fn kind_and_target_come_from_the_tool() {
        let cases = [
            (logs("c", "SELECT * FROM t", 1), "SQL", SignalClass::Logs),
            (
                rec("c", "SearchAround", "q", json!({"type": "traces"}), 1, true),
                "SQL",
                SignalClass::Traces,
            ),
            (
                rec(
                    "c",
                    "ExtractPatterns",
                    "q",
                    json!({"type": "metrics"}),
                    1,
                    true,
                ),
                "SQL",
                SignalClass::Metrics,
            ),
            (prom("c", "up", 1), "PromQL", SignalClass::Metrics),
            (
                rec("c", "PrometheusQuery", "up", json!({}), 1, true),
                "PromQL",
                SignalClass::Metrics,
            ),
            (
                rec("c", "PrometheusSeries", "up", json!({}), 1, true),
                "PromQL",
                SignalClass::Metrics,
            ),
            (
                rec("c", "GetLatestTraces", "f", json!({}), 1, true),
                "Traces",
                SignalClass::Traces,
            ),
            (
                shell("c", "gh pr diff 812", 1, true),
                "GitHub",
                SignalClass::Change,
            ),
            (
                shell("c", "cd /repo && git show abc123", 1, true),
                "Git",
                SignalClass::Change,
            ),
            (
                rec(
                    "c",
                    "cli_kubectl",
                    "kubectl get pods",
                    json!({"command": "kubectl get pods"}),
                    1,
                    true,
                ),
                "CLI",
                SignalClass::Infra,
            ),
            (
                rec("c", "GetIncident", "inc_1", json!({}), 1, true),
                "GetIncident",
                SignalClass::Context,
            ),
            (
                rec("c", "ExecuteCode", "x", json!({}), 1, true),
                "ExecuteCode",
                SignalClass::Unclassified,
            ),
        ];
        for (record, kind, target) in cases {
            assert_eq!(evidence_kind(&record), kind, "{}", record.tool);
            assert_eq!(record.signal, target, "{}", record.tool);
        }
        // Through build_evidence: whatever the item says, the entry reads the call.
        let ledger = ledger_of(&[hyp(
            1,
            "h1",
            "root_cause",
            vec![item("e1", PROM, "up", "supports", "decisive")],
        )]);
        let (entries, _) = build_evidence(ledger.as_ref(), &[prom("c1", "up", 1)]);
        assert_eq!(
            (entries[0].kind.as_str(), entries[0].target),
            ("PromQL", SignalClass::Metrics)
        );
        assert_eq!(
            serde_json::to_value(entries[0].target).unwrap(),
            json!("metrics")
        );
    }

    /// Stream, times and query come from the persisted input.
    #[test]
    fn targets_are_extracted_from_the_tool_input() {
        let sql = r#"SELECT count(*) FROM "checkout_api" WHERE code >= 500"#;
        let t = evidence_target(
            SQL,
            &json!({"type": "logs", "request_body": {"query": {"sql": sql, "start_time": 1_000, "end_time": "2000"}}}),
        );
        assert_eq!(t.signal, SignalClass::Logs);
        assert_eq!(t.streams, ["checkout_api"]);
        assert_eq!(t.sql.as_deref(), Some(sql));
        assert_eq!((t.start_us, t.end_us), (Some(1_000), Some(2_000)));
        assert_eq!((t.promql, t.filter), (None, None));

        let t = evidence_target(
            "PrometheusRangeQuery",
            &json!({"query": "rate(x[5m])", "start": "2026-10-16T10:00:00Z", "end": 1_792_145_000}),
        );
        assert_eq!(t.signal, SignalClass::Metrics);
        assert_eq!(t.promql.as_deref(), Some("rate(x[5m])"));
        assert_eq!(t.start_us, Some(1_792_144_800_000_000));
        assert_eq!(t.end_us, Some(1_792_145_000_000_000));
        assert!(t.streams.is_empty());
        let t = evidence_target(
            "PrometheusRangeQuery",
            &json!({"query": "up", "start": "1792144800.5", "end": "soon"}),
        );
        assert_eq!((t.start_us, t.end_us), (Some(1_792_144_800_500_000), None));
        // The agent often passes microseconds, which the PromQL API reads by magnitude.
        let t = evidence_target(
            "PrometheusRangeQuery",
            &json!({"query": "up", "start": "1777052100000000", "end": 1_777_053_006_626_864_i64}),
        );
        assert_eq!(
            (t.start_us, t.end_us),
            (Some(1_777_052_100_000_000), Some(1_777_053_006_626_864))
        );
        let t = evidence_target(
            "PrometheusQuery",
            &json!({"query": "up", "time": "2026-10-16T10:00:00+02:00"}),
        );
        assert_eq!(t.start_us, Some(1_792_137_600_000_000));
        assert_eq!(t.end_us, t.start_us, "an instant query is a point");

        let t = evidence_target(
            "GetLatestTraces",
            &json!({"stream_name": "default", "start_time": 5, "end_time": 9, "filter": "service_name='checkout'"}),
        );
        assert_eq!(t.signal, SignalClass::Traces);
        assert_eq!(t.streams, ["default"]);
        assert_eq!((t.start_us, t.end_us), (Some(5), Some(9)));
        assert_eq!(t.filter.as_deref(), Some("service_name='checkout'"));

        let t = evidence_target(BASH, &json!({"command": "git diff HEAD~1"}));
        assert_eq!(
            t,
            EvidenceTarget {
                signal: SignalClass::Change,
                streams: vec![],
                sql: None,
                promql: None,
                filter: None,
                start_us: None,
                end_us: None,
                command: Some("git diff HEAD~1".into()),
            }
        );
        // Absent or unparsable values stay empty.
        let t = evidence_target(
            SQL,
            &json!({"request_body": {"query": {"sql": "", "start_time": "later"}}}),
        );
        assert_eq!((t.sql, t.streams.len(), t.start_us), (None, 0, None));

        // Shell and cli_* calls carry their command for "Copy query" only.
        let record = shell("c1", "git diff HEAD~1 -- src/pool.rs", 1, true);
        assert_eq!(
            record.target.command.as_deref(),
            Some("git diff HEAD~1 -- src/pool.rs")
        );
        assert_eq!(
            (
                record.target.sql,
                record.target.promql,
                record.target.filter
            ),
            (None, None, None)
        );
        let t = evidence_target("shell", &json!({"cmd": "git show abc"}));
        assert_eq!(t.command.as_deref(), Some("git show abc"));
        let t = evidence_target("cli_kubectl", &json!({"command": "kubectl get pods"}));
        assert_eq!(
            (t.signal, t.command.as_deref()),
            (SignalClass::Infra, Some("kubectl get pods"))
        );
        assert_eq!(
            evidence_target(
                SQL,
                &json!({"command": "x", "request_body": {"query": {"sql": "SELECT 1"}}})
            )
            .command,
            None
        );
        assert_eq!(
            evidence_target(PROM, &json!({"query": "up", "command": "x"})).command,
            None
        );
        assert!(
            serde_json::to_value(evidence_target(PROM, &json!({"query": "up"})))
                .unwrap()
                .get("command")
                .is_none()
        );
    }

    /// The summary comes from the output.
    #[test]
    fn result_summaries_are_built_from_the_output() {
        let series: Vec<_> = (0..6)
            .map(|i| json!({"metric": {"pod": i}, "values": (0..40).map(|t| json!([t, "1"])).collect::<Vec<_>>()}))
            .collect();
        let output =
            json!({"status": "success", "data": {"resultType": "matrix", "result": series}});
        assert_eq!(
            summarize_result("PrometheusRangeQuery", &output),
            ("6 series · 240 points".to_string(), Some(6))
        );
        // A JSON string body and an `{"output": "<json>"}` wrapper read the same.
        assert_eq!(
            summarize_result("PrometheusRangeQuery", &json!(output.to_string())).0,
            "6 series · 240 points"
        );
        assert_eq!(
            summarize_result(
                "PrometheusRangeQuery",
                &json!({"output": output.to_string()})
            )
            .0,
            "6 series · 240 points"
        );
        let instant = json!({"data": {"result": [{"value": [1, "1"]}]}});
        assert_eq!(
            summarize_result("PrometheusQuery", &instant).0,
            "1 series · 1 point"
        );
        let scalar = json!({"data": {"resultType": "scalar", "result": [1, "42"]}});
        assert_eq!(
            summarize_result("PrometheusQuery", &scalar),
            ("scalar · 42".to_string(), Some(1))
        );
        let untyped = json!({"data": {"result": [1, "7"]}});
        assert_eq!(
            summarize_result("PrometheusQuery", &untyped).0,
            "scalar · 7"
        );
        // A metadata tool is not one of the three query tools.
        assert_eq!(
            evidence_target("PrometheusLabels", &json!({"query": "up"})).promql,
            None
        );

        let hits = json!({"hits": [{}, {}, {}], "total": 120, "took": 15});
        assert_eq!(
            summarize_result(SQL, &hits),
            ("3 rows · 120 total · took 15 ms".to_string(), Some(3))
        );
        let all = json!({"hits": [{}], "total": 1, "took": 4});
        assert_eq!(summarize_result(SQL, &all).0, "1 row · took 4 ms");

        let traces = json!({"hits": [{}, {}]});
        assert_eq!(
            summarize_result("GetLatestTraces", &traces),
            ("2 traces".to_string(), Some(2))
        );

        let sh = json!({"output": "a\nb\nc", "metadata": {"exit": 1}});
        assert_eq!(
            summarize_result(BASH, &sh),
            ("exit 1 · 3 lines".to_string(), None)
        );
        assert_eq!(
            summarize_result("cli_kubectl", &json!("one line")).0,
            "exit 0 · 1 line"
        );

        assert_eq!(
            summarize_result("GetIncident", &json!("hello")),
            ("OK · 5 B".to_string(), None)
        );
    }

    /// SQL outputs with `agent_options.output_format` carry rows in a text `data` field.
    #[test]
    fn text_table_outputs_count_their_rows() {
        let s1_table = "| _timestamp | service_name | level | message | http_status | latency_ms | upstream | k8s_namespace_name |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n| 1792125252548309 | checkout_p3s1 | error | payment gateway timeout after 5000ms calling POST /v1/charges | 504 | 5283 | payments-gateway | shop |\n| 1792125246548309 | checkout_p3s1 | info | checkout completed | 200 | 120 |  | shop |\n| 1792125240548309 | checkout_p3s1 | info | checkout completed | 200 | 50 |  | shop |\n";
        let s1 = json!({"took": 45, "hits": [], "total": 40, "from": 0, "size": 100,
                        "columns": ["_timestamp", "service_name", "level", "message", "http_status", "latency_ms", "upstream", "k8s_namespace_name"],
                        "scan_size": 0, "data": s1_table});
        // The tool part stores the body as a string (`output_type: str`).
        assert_eq!(
            summarize_result(SQL, &json!(s1.to_string())),
            ("3 rows · 40 total · took 45 ms".to_string(), Some(3))
        );
        let mut s1_tagged = s1.clone();
        s1_tagged["format"] = json!("md_table");
        assert_eq!(
            summarize_result(SQL, &s1_tagged).0,
            "3 rows · 40 total · took 45 ms"
        );

        let r_s4 = r#"{"took":39,"hits":[],"total":1,"from":0,"size":10,"columns":["max_ts","min_ts","total","errors"],"scan_size":0,"data":"max_ts,min_ts,total,errors\n1792126625823314,1792126391823314,40,14","format":"csv"}"#;
        assert_eq!(
            summarize_result(SQL, &json!(r_s4)),
            ("1 row · took 39 ms".to_string(), Some(1))
        );
        let mut untagged: serde_json::Value = serde_json::from_str(r_s4).unwrap();
        untagged.as_object_mut().unwrap().remove("format");
        assert_eq!(
            summarize_result(SQL, &untagged).0,
            "1 row · took 39 ms",
            "csv without `format`"
        );
        assert_eq!(
            summarize_result(SQL, &json!({"output": r_s4})).0,
            "1 row · took 39 ms"
        );

        // Non-empty `hits` win over `data`.
        let both = json!({"hits": [{}, {}], "total": 2, "took": 3, "data": "a\n1\n2\n3\n4\n5", "format": "csv"});
        assert_eq!(
            summarize_result(SQL, &both),
            ("2 rows · took 3 ms".to_string(), Some(2))
        );
        // `total` shows only when larger than the rows.
        let csv =
            |total: u64| json!({"hits": [], "total": total, "data": "a\n1\n2", "format": "csv"});
        assert_eq!(summarize_result(SQL, &csv(2)).0, "2 rows");
        assert_eq!(summarize_result(SQL, &csv(9)).0, "2 rows · 9 total");
        // A header-only table is zero rows.
        let empty = json!({"hits": [], "total": 0, "took": 1, "data": "| a | b |\n|---|---|\n", "format": "md_table"});
        assert_eq!(
            summarize_result(SQL, &empty),
            ("0 rows · took 1 ms".to_string(), Some(0))
        );

        // An unknown format with no hits is "OK · <size>".
        let unknown = json!({"took": 3, "data": "PAR1....", "format": "parquet"});
        assert_eq!(
            summarize_result(SQL, &unknown),
            (format!("OK · {} B", unknown.to_string().len()), None)
        );
    }

    /// An output with a `patterns` array counts patterns.
    #[test]
    fn pattern_outputs_count_patterns() {
        let out = json!({"patterns": [{"template": "a"}, {"template": "b"}, {"template": "c"}], "took": 5});
        assert_eq!(
            summarize_result("ExtractPatterns", &out),
            ("3 patterns".to_string(), Some(3))
        );
        assert_eq!(
            summarize_result("ExtractPatterns", &json!(out.to_string())).0,
            "3 patterns"
        );
        assert_eq!(
            summarize_result("ExtractPatterns", &json!({"patterns": [{}]})).0,
            "1 pattern"
        );
    }

    #[test]
    fn an_unknown_format_with_empty_hits_is_ok_with_size() {
        let unknown =
            json!({"took": 3, "hits": [], "total": 7, "data": "PAR1....", "format": "parquet"});
        assert_eq!(
            summarize_result(SQL, &unknown),
            (format!("OK · {} B", unknown.to_string().len()), None)
        );
    }

    /// The data span is the in-range timestamps of the rows, whatever their format.
    #[test]
    fn observed_windows_come_from_the_row_timestamps_inside_the_queried_range() {
        // The QA run: queried 19:05:00–19:50:00, the data ends at 19:35:08.
        let (start, end) = (1_792_177_500_333_373_i64, 1_792_180_200_333_373_i64);
        let sql_input = json!({"type": "logs", "request_body": {"query": {
            "sql": "SELECT * FROM checkout_logs", "start_time": start, "end_time": end}}});
        let target = evidence_target(SQL, &sql_input);
        let window = |s: i64, e: i64| Some(TimeWindow { start: s, end: e });

        // JSON hits: `_timestamp` and MIN/MAX(_timestamp) aliases; counts, codes, durations are not
        // times.
        let rows = json!({"took": 4, "total": 2, "hits": [
            {"_timestamp": 1_792_179_308_166_386_i64, "status": 503, "duration_ms": 5000},
            {"level": "error", "cnt": 217, "first_ts": 1_792_178_590_943_220_i64, "last_ts": 1_792_179_300_000_000_i64},
        ]});
        assert_eq!(
            observed_window(SQL, &rows, &target),
            window(1_792_178_590_943_220, 1_792_179_308_166_386)
        );
        // The same result as the stored tool output string.
        assert_eq!(
            observed_window(SQL, &json!(rows.to_string()), &target),
            window(1_792_178_590_943_220, 1_792_179_308_166_386)
        );
        // A text table, with a date cell and a microsecond cell.
        let table = json!({"took": 4, "hits": [], "total": 2, "format": "md_table",
            "data": "| ts | n |\n| --- | --- |\n| 2026-10-16T19:20:00Z | 3 |\n| 1792179308166386 | 1 |"});
        assert_eq!(
            observed_window(SQL, &table, &target),
            window(1_792_178_400_000_000, 1_792_179_308_166_386)
        );
        // Rows with no time in the range, and an empty result, show no data span.
        let counts = json!({"hits": [{"cnt": 434, "ts": 1_000}], "total": 1});
        assert_eq!(observed_window(SQL, &counts, &target), None);
        assert_eq!(
            observed_window(SQL, &json!({"hits": [], "total": 0}), &target),
            None
        );
        // A call that names no range has nothing to anchor the times to.
        let unanchored = evidence_target(SQL, &json!({"request_body": {"query": {"sql": "x"}}}));
        assert_eq!(observed_window(SQL, &rows, &unanchored), None);
        // Shell output is never read for times.
        assert_eq!(observed_window(BASH, &rows, &target), None);

        // PromQL samples are epoch seconds; the last sample bounds the data.
        let prom_target = evidence_target(
            PROM,
            &json!({"query": "rate(x[5m])", "start": 1_792_177_500, "end": 1_792_180_200}),
        );
        let matrix = json!({"status": "success", "data": {"resultType": "matrix", "result": [
            {"metric": {"service": "checkout-api"}, "values": [[1_792_178_590.5, "0.1"], [1_792_179_280, "0.506"]]},
        ]}});
        assert_eq!(
            observed_window(PROM, &matrix, &prom_target),
            window(1_792_178_590_500_000, 1_792_179_280_000_000)
        );
    }

    /// One decisive citation makes the entry decisive.
    #[test]
    fn an_entry_with_a_decisive_citation_is_decisive() {
        let ledger = ledger_of(&[
            hyp(
                1,
                "h1",
                "root_cause",
                vec![item("e1", PROM, "q", "supports", "supporting")],
            ),
            hyp(
                2,
                "h2",
                "ruled_out",
                vec![item("e2", PROM, "q", "rules_out", "decisive")],
            ),
            hyp(
                3,
                "h3",
                "symptom",
                vec![item("e3", PROM, "other", "supports", "supporting")],
            ),
        ]);
        let (entries, _) = build_evidence(
            ledger.as_ref(),
            &[prom("c1", "q", 1), prom("c2", "other", 2)],
        );
        assert_eq!(
            entries.iter().map(|e| e.decisive).collect::<Vec<_>>(),
            [true, false]
        );
    }

    /// A context call cited as decisive (a code read, the incident itself) is listed, but not as
    /// decisive: it never counts toward the band, so the list must not claim it does.
    #[test]
    fn a_context_call_cited_as_decisive_is_not_decisive() {
        let ledger = ledger_of(&[hyp(
            1,
            "h1",
            "root_cause",
            vec![
                item("e1", "GetIncident", "inc_1", "supports", "decisive"),
                item("e2", PROM, "q", "supports", "decisive"),
            ],
        )]);
        let (entries, unverified) = build_evidence(
            ledger.as_ref(),
            &[
                rec("c1", "GetIncident", "inc_1", json!({}), 1, true),
                prom("c2", "q", 2),
            ],
        );
        assert!(unverified.is_empty());
        assert_eq!(
            entries
                .iter()
                .map(|e| (e.target, e.decisive))
                .collect::<Vec<_>>(),
            [(SignalClass::Context, false), (SignalClass::Metrics, true)]
        );
    }

    /// An item with no successful call is unverified (`not_run` or `failed`), never an entry.
    #[test]
    fn unverified_items_are_listed_apart() {
        let ledger = ledger_of(&[hyp(
            1,
            "h1",
            "root_cause",
            vec![
                item("e7", PROM, "never ran", "supports", "decisive"),
                item("e8", BASH, "gh pr diff 812", "supports", "decisive"),
                item("e9", PROM, "q", "supports", "decisive"),
            ],
        )]);
        let log = [shell("c1", "gh pr diff 812", 1, false), prom("c2", "q", 2)];
        let (entries, unverified) = build_evidence(ledger.as_ref(), &log);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].ids, ["e9"]);
        assert_eq!(
            unverified,
            vec![
                UnverifiedCitation {
                    hypothesis_id: "h1".into(),
                    evidence_id: "e7".into(),
                    tool: PROM.into(),
                    call_ref: None,
                    query: "never ran".into(),
                    reason: UnverifiedReason::NotRun,
                },
                UnverifiedCitation {
                    hypothesis_id: "h1".into(),
                    evidence_id: "e8".into(),
                    tool: BASH.into(),
                    call_ref: None,
                    query: "gh pr diff 812".into(),
                    reason: UnverifiedReason::Failed,
                },
            ]
        );
        assert_eq!(
            serde_json::to_value(UnverifiedReason::NotRun).unwrap(),
            json!("not_run")
        );
        assert_eq!(
            serde_json::to_value(UnverifiedReason::Failed).unwrap(),
            json!("failed")
        );
    }

    /// The same SQL over a baseline and the incident window: each ref links its own call.
    #[test]
    fn refs_link_each_citation_to_the_call_it_names() {
        let ledger = ledger_of(&[hyp(
            1,
            "h1",
            "root_cause",
            vec![
                cited("e1", SQL, "incident", "supports"),
                cited("e2", SQL, "baseline", "contradicts"),
                cited("e3", SQL, "never", "supports"),
            ],
        )]);
        let log = [
            logs("baseline", "SELECT count(*) FROM app", 1),
            logs("incident", "SELECT count(*) FROM app", 2),
        ];
        let (entries, unverified) = build_evidence(ledger.as_ref(), &log);
        assert_eq!(
            entries
                .iter()
                .map(|e| (e.ids[0].as_str(), e.call_id.as_str()))
                .collect::<Vec<_>>(),
            [("e2", "baseline"), ("e1", "incident")]
        );
        assert_eq!(
            unverified
                .iter()
                .map(|u| (u.evidence_id.as_str(), u.reason))
                .collect::<Vec<_>>(),
            [("e3", UnverifiedReason::NotRun)]
        );
        assert_eq!(
            unverified[0].call_ref.as_deref(),
            Some(crate::meta::oncall::confidence::call_ref("never").as_str())
        );
    }

    #[test]
    fn a_reused_id_with_another_query_numbers_by_its_own_first_citation() {
        let ledger = ledger_of(&[
            hyp(
                3,
                "h1",
                "testing",
                vec![item("e2", PROM, "q_late", "supports", "supporting")],
            ),
            hyp(
                5,
                "h3",
                "testing",
                vec![item("e4", PROM, "q_mid", "supports", "supporting")],
            ),
            hyp(
                8,
                "h2",
                "testing",
                vec![item("e2", PROM, "q_early", "supports", "decisive")],
            ),
        ])
        .unwrap();
        let seqs: Vec<(&str, &str, i64)> = ledger
            .hypotheses
            .iter()
            .flat_map(|h| {
                h.evidence
                    .iter()
                    .map(move |e| (h.id.as_str(), e.query.as_str(), e.first_cited_seq))
            })
            .collect();
        assert_eq!(
            seqs,
            [
                ("h1", "q_late", 3),
                ("h3", "q_mid", 5),
                ("h2", "q_early", 8)
            ]
        );

        let log = [
            prom("c_early", "q_early", 1),
            prom("c_mid", "q_mid", 2),
            prom("c_late", "q_late", 50),
        ];
        let (entries, unverified) = build_evidence(Some(&ledger), &log);
        assert!(unverified.is_empty());
        let numbered: Vec<(u32, &str, Vec<&str>)> = entries
            .iter()
            .map(|e| {
                (
                    e.number,
                    e.call_id.as_str(),
                    e.ids.iter().map(String::as_str).collect(),
                )
            })
            .collect();
        assert_eq!(
            numbered,
            [
                (1, "c_late", vec!["e2"]),
                (2, "c_mid", vec!["e4"]),
                (3, "c_early", vec!["e2"])
            ]
        );
    }

    #[test]
    fn the_same_item_reused_keeps_one_first_seq() {
        let ledger = ledger_of(&[
            hyp(
                4,
                "h1",
                "testing",
                vec![item("e1", PROM, "rate(x[5m])", "supports", "supporting")],
            ),
            hyp(
                6,
                "h3",
                "testing",
                vec![item("e3", PROM, "other", "supports", "supporting")],
            ),
            hyp(
                9,
                "h2",
                "ruled_out",
                vec![item(
                    "e1",
                    "o2_PrometheusRangeQuery",
                    " rate(x[5m]) ;",
                    "rules_out",
                    "decisive",
                )],
            ),
            hyp(
                11,
                "h1",
                "root_cause",
                vec![item("e1", PROM, "rate(x[5m])", "supports", "decisive")],
            ),
        ])
        .unwrap();
        let firsts: Vec<i64> = ledger
            .hypotheses
            .iter()
            .flat_map(|h| {
                h.evidence
                    .iter()
                    .filter(|e| e.id == "e1")
                    .map(|e| e.first_cited_seq)
            })
            .collect();
        assert_eq!(firsts, [4, 4]);
        let (entries, _) = build_evidence(
            Some(&ledger),
            &[prom("c_other", "other", 1), prom("c1", "rate(x[5m])", 2)],
        );
        let numbered: Vec<(u32, &str, usize)> = entries
            .iter()
            .map(|e| (e.number, e.call_id.as_str(), e.citations.len()))
            .collect();
        assert_eq!(numbered, [(1, "c1", 2), (2, "c_other", 1)]);
    }

    /// A SearchSQL output as o2-ai's tool part carries it: the search response as a JSON string.
    #[test]
    fn change_rows_need_a_diff_or_an_old_and_new_value() {
        let output =
            |hits: Value| Value::String(json!({"took": 4, "hits": hits, "total": 1}).to_string());
        let deploy = json!({"_timestamp": 1_792_140_000_000_000_i64, "service": "inventory-svc",
            "version": "v3.8.1", "previous_version": "v3.8.0", "author": "dev.priya",
            "change_summary": "Tune DB pool", "config_diff": "DB_POOL_MAX_SIZE: 50 -> 5"});
        let rows = change_rows(SQL, &output(json!([deploy.clone()]))).unwrap();
        assert!(rows.contains("v3.8.1"), "{rows}");

        let mut versions_only = deploy.clone();
        versions_only.as_object_mut().unwrap().remove("config_diff");
        assert!(change_rows(SQL, &output(json!([versions_only]))).is_some());
        let flag = json!({"flag": "checkout_v2", "old_value": "off", "new_value": "on"});
        assert!(change_rows(SQL, &output(json!([flag]))).is_some());

        for not_a_change in [
            json!({"service": "inventory-svc", "change_summary": "Tune DB pool"}),
            json!({"version": "v3.8.1", "previous_version": "v3.8.1"}),
            json!({"version": "v3.8.1", "previous_version": ""}),
            json!({"count": 463, "previous_count": 12, "diff": 451}),
            json!({"level": "error", "message": "pool exhausted"}),
        ] {
            assert_eq!(
                change_rows(SQL, &output(json!([not_a_change.clone()]))),
                None,
                "{not_a_change}"
            );
        }
        assert_eq!(
            change_rows("GetLatestTraces", &output(json!([deploy]))),
            None
        );
    }

    /// The renderer's own output for `hits` in `format`, as o2-ai's tool part stores it.
    fn rendered(hits: &[Value], format: crate::meta::search::OutputFormat) -> Value {
        let mut res = crate::meta::search::Response {
            hits: hits.to_vec(),
            total: hits.len(),
            took: 4,
            ..Default::default()
        };
        crate::meta::agent_format::apply_output_format(&mut res, format);
        Value::String(serde_json::to_string(&res).unwrap())
    }

    /// A change row reads the same from JSON hits as from the CSV, markdown and ndjson renderings.
    #[test]
    fn text_table_results_keep_change_rows_and_windows() {
        use crate::meta::search::OutputFormat;

        let (start, end) = (1_792_177_500_333_373_i64, 1_792_180_200_333_373_i64);
        let target = evidence_target(
            SQL,
            &json!({"request_body": {"query": {"sql": "SELECT * FROM deploys",
                "start_time": start, "end_time": end}}}),
        );
        let deploy = json!({"_timestamp": 1_792_178_590_943_220_i64, "service": "inventory-svc",
            "version": "v3.8.1", "previous_version": "v3.8.0", "replicas": 3,
            "change_summary": "Tune pool | \"fast\"\u{2028}path",
            "config_diff": "DB_POOL_MAX_SIZE: 50 -> 5, idle: 10"});
        let other = json!({"_timestamp": 1_792_179_308_166_386_i64, "service": "checkout",
            "version": "v1", "previous_version": "v1", "replicas": 2, "change_summary": "noop"});
        let hits = [deploy, other];
        let json_out = rendered(&hits, OutputFormat::Json);
        let expected_rows = change_rows(SQL, &json_out).unwrap();
        assert!(expected_rows.contains("inventory-svc"), "{expected_rows}");
        assert!(!expected_rows.contains("checkout"), "{expected_rows}");
        let expected_window = observed_window(SQL, &json_out, &target);
        assert_eq!(
            expected_window,
            Some(TimeWindow {
                start: 1_792_178_590_943_220,
                end: 1_792_179_308_166_386
            })
        );
        for (format, name) in [
            (OutputFormat::Csv, "csv"),
            (OutputFormat::MdTable, "md_table"),
        ] {
            let out = rendered(&hits, format);
            assert!(
                out.as_str()
                    .unwrap()
                    .contains(&format!(r#""format":"{name}""#))
            );
            assert_eq!(
                change_rows(SQL, &out).as_ref(),
                Some(&expected_rows),
                "{name}"
            );
            assert_eq!(
                observed_window(SQL, &out, &target),
                expected_window,
                "{name}"
            );
            assert_eq!(summarize_result(SQL, &out).1, Some(2), "{name}");
        }

        // A wide, mostly empty result falls back to ndjson whatever format was asked for.
        let mut sparse = hits.to_vec();
        sparse.extend((0..24).map(|i| json!({format!("f{i}"): i})));
        let out = rendered(&sparse, OutputFormat::Csv);
        assert!(
            out.as_str().unwrap().contains(r#""format":"ndjson""#),
            "{out}"
        );
        assert_eq!(change_rows(SQL, &out).as_ref(), Some(&expected_rows));
        assert_eq!(observed_window(SQL, &out, &target), expected_window);
        assert_eq!(summarize_result(SQL, &out).1, Some(26));
    }

    /// A multi-line cell arrives as a literal `\n`; the row is still one row and still a change.
    #[test]
    fn an_escaped_newline_stays_inside_its_row() {
        use crate::meta::search::OutputFormat;

        let flag = json!({"flag": "checkout_v2", "old_value": "off\non", "new_value": "on"});
        for format in [OutputFormat::Csv, OutputFormat::MdTable] {
            let out = rendered(std::slice::from_ref(&flag), format);
            let rows = change_rows(SQL, &out).unwrap();
            assert!(rows.contains(r#""old_value":"off\\non""#), "{rows}");
            assert_eq!(summarize_result(SQL, &out).1, Some(1), "{rows}");
        }
    }

    /// A trailing empty record is a row, not a stray newline.
    #[test]
    fn a_trailing_empty_csv_record_is_a_row() {
        use crate::meta::search::OutputFormat;

        let hits = [json!({"v": "x"}), json!({"v": ""})];
        let out = rendered(&hits, OutputFormat::Csv);
        assert!(
            out.as_str().unwrap().contains(r#""data":"v\nx\n""#),
            "{out}"
        );
        assert_eq!(summarize_result(SQL, &out).1, Some(2));
        let empty = rendered(&[], OutputFormat::Csv);
        assert_eq!(summarize_result(SQL, &empty).1, Some(0));
        assert_eq!(change_rows(SQL, &empty), None);
    }

    /// JSON text "10" -> "20" is a config change; CSV keeps it text by quoting, markdown by doubt.
    #[test]
    fn numeric_looking_text_stays_a_change_in_every_format() {
        use crate::meta::search::OutputFormat;

        let limit = json!({"service": "api", "old_limit": "10", "new_limit": "20"});
        let delta = json!({"count": 463, "previous_count": 12});
        for format in [OutputFormat::Json, OutputFormat::Csv, OutputFormat::MdTable] {
            let out = rendered(std::slice::from_ref(&limit), format);
            let rows = change_rows(SQL, &out).unwrap_or_else(|| panic!("{format:?}: {out}"));
            assert!(rows.contains("api"), "{format:?}: {rows}");
        }
        let csv = rendered(std::slice::from_ref(&limit), OutputFormat::Csv);
        assert!(csv.as_str().unwrap().contains(r#"\"10\""#), "{csv}");
        for format in [OutputFormat::Json, OutputFormat::Csv] {
            let out = rendered(std::slice::from_ref(&delta), format);
            assert_eq!(change_rows(SQL, &out), None, "{format:?}: a numeric delta");
        }
    }

    /// A headerless CSV is keyed by `columns`; a markdown row of dashes is data, not a separator.
    #[test]
    fn table_parsers_keep_every_record() {
        use crate::meta::search::OutputFormat;

        let headerless = json!({"format": "csv", "columns": ["old_mode", "mode"],
            "data": "a,b\nc,d"});
        assert_eq!(summarize_result(SQL, &headerless).1, Some(2));
        assert!(
            change_rows(SQL, &headerless)
                .unwrap()
                .contains(r#""old_mode":"a""#)
        );
        let with_header = json!({"format": "csv", "columns": ["old_mode", "mode"],
            "data": "old_mode,mode\na,b"});
        assert_eq!(summarize_result(SQL, &with_header).1, Some(1));

        let hits = [json!({"v": "---"}), json!({"v": "-|-"}), json!({"v": "x"})];
        let out = rendered(&hits, OutputFormat::MdTable);
        assert_eq!(summarize_result(SQL, &out).1, Some(3), "{out}");
        let csv = rendered(&hits, OutputFormat::Csv);
        assert_eq!(summarize_result(SQL, &csv).1, Some(3), "{csv}");
    }

    /// A spilled result keeps no rows; its `_o2_meta.evidence` still yields the change and window.
    #[test]
    fn a_spill_pointer_grades_from_its_evidence_summary() {
        let (start, end) = (1_792_177_500_000_000_i64, 1_792_180_200_000_000_i64);
        let target = evidence_target(
            SQL,
            &json!({"request_body": {"query": {"sql": "SELECT * FROM deploys",
                "start_time": start, "end_time": end}}}),
        );
        let pointer = "This result was 90000 bytes, so it was written to /w/x.json (3 lines).";
        let spilled = |observed: Value| {
            let meta = json!({"_o2_meta": {"rows_cut": false, "evidence": {
                "observed": observed,
                "change_rows": r#"{"version":"v2","previous_version":"v1"}"#}}});
            json!({"output": format!("{pointer}\n{meta}")})
        };
        let inside = json!({"start": start + 10, "end": end - 10});
        let out = spilled(inside);
        assert!(change_rows(SQL, &out).unwrap().contains("v2"));
        assert_eq!(
            observed_window(SQL, &out, &target),
            Some(TimeWindow {
                start: start + 10,
                end: end - 10
            })
        );
        let outside = spilled(json!({"start": start - 10, "end": end}));
        assert_eq!(observed_window(SQL, &outside, &target), None);
        assert_eq!(change_rows("GetLatestTraces", &out), None);
        let direct = json!({"hits": [], "_o2_evidence": {"change_rows": "{\"diff\":\"x\"}"}});
        assert!(change_rows(SQL, &direct).is_some());
    }

    /// Markdown reads a numeric delta as possible text; the typed sidecar overrules it either way.
    #[test]
    fn the_typed_summary_decides_whether_a_text_table_holds_a_change() {
        use crate::meta::search::OutputFormat;

        let delta = json!({"service": "api", "old_count": 12, "new_count": 463});
        let md = rendered(std::slice::from_ref(&delta), OutputFormat::MdTable);
        assert!(
            change_rows(SQL, &md).is_some(),
            "no sidecar: markdown doubt"
        );
        let with = |summary: Value| {
            let mut body: Value = serde_json::from_str(md.as_str().unwrap()).unwrap();
            body["_o2_evidence"] = summary;
            body
        };
        assert_eq!(
            change_rows(SQL, &with(json!({}))),
            None,
            "an explicit no-change"
        );
        assert_eq!(
            change_rows(SQL, &with(json!({"change_rows": ""}))),
            None,
            "an empty change list"
        );
        let typed = with(json!({"change_rows": "{\"old_mode\":\"a\",\"mode\":\"b\"}"}));
        assert_eq!(
            change_rows(SQL, &typed).as_deref(),
            Some(r#"{"old_mode":"a","mode":"b"}"#)
        );
    }

    /// A summary the server cut keeps its rows; one that kept none never reads as no change.
    #[test]
    fn a_cut_typed_summary_is_never_an_explicit_no_change() {
        use crate::meta::search::OutputFormat;

        let delta = json!({"service": "api", "old_count": 12, "new_count": 463});
        let md = rendered(std::slice::from_ref(&delta), OutputFormat::MdTable);
        let with = |summary: Value| {
            let mut body: Value = serde_json::from_str(md.as_str().unwrap()).unwrap();
            body["_o2_evidence"] = summary;
            body
        };
        let kept = r#"{"service":"api","diff":"- image: v1…"}"#;
        assert_eq!(
            change_rows(SQL, &with(json!({"change_rows": kept, "truncated": true}))).as_deref(),
            Some(kept)
        );
        assert!(change_rows(SQL, &with(json!({"truncated": true}))).is_some());
        assert_eq!(change_rows(SQL, &with(json!({"truncated": false}))), None);
    }

    #[test]
    fn a_dropped_typed_summary_leaves_a_text_table_change_unknown() {
        use crate::meta::search::OutputFormat;

        let delta = json!({"service": "api", "old_count": 12, "new_count": 463});
        let md = rendered(std::slice::from_ref(&delta), OutputFormat::MdTable);
        let mut body: Value = serde_json::from_str(md.as_str().unwrap()).unwrap();
        body["_o2_meta"] = json!({"evidence_truncated": true});
        assert_eq!(change_rows(SQL, &body), None, "top-level meta");
        let text = format!(
            "{}\n{}",
            md.as_str().unwrap(),
            json!({"_o2_meta": {"evidence_truncated": true}})
        );
        assert_eq!(
            change_rows(SQL, &json!({ "output": text })),
            None,
            "meta line in text"
        );
        body["_o2_meta"] = json!({"evidence_truncated": false});
        assert!(change_rows(SQL, &body).is_some(), "the flag alone decides");
    }
}
