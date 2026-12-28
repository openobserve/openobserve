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

//! Variable substitution ported from the live panel loader, so public results run the same SQL.

use std::collections::{BTreeMap, BTreeSet};

use config::meta::dashboards::Dashboard;
use regex::{Captures, Regex};

/// The list formats, then a date variable's (longer epoch names first).
const VARIABLE_FORMATS: &str = "csv|pipe|doublequote|singlequote|iso|dmy|mdy|epochms|epochus|epoch";
const DATE_FORMATS: [&str; 6] = ["iso", "dmy", "mdy", "epochms", "epochus", "epoch"];
/// What an unset or empty value becomes; the server reads a filter on it as "all".
pub(super) const SELECT_ALL_VALUE: &str = "_o2_all_";
const MIN_PERCENTILE_SAMPLES: f64 = 20.0;
/// The live panel divides the range by its pixel width and falls back to this without one.
const PANEL_WIDTH_PX: f64 = 1000.0;
const DEFAULT_SCRAPE_SECS: f64 = 15.0;

/// A link's frozen values and the dashboard's variables, resolved per panel by scope.
pub struct QueryVars {
    vars: Vec<ScopedVar>,
    frozen: BTreeMap<String, serde_json::Value>,
    scrape_secs: f64,
}

impl QueryVars {
    /// Only the dashboard's own variables are substituted; dynamic filters never apply publicly.
    pub fn new(
        dash: &Dashboard,
        frozen: BTreeMap<String, serde_json::Value>,
        scrape_secs: Option<f64>,
    ) -> Self {
        let vars = dash
            .v8
            .as_ref()
            .and_then(|v8| v8.variables.as_ref())
            .map(|vars| {
                vars.list
                    .iter()
                    .filter(|v| v.type_field != "dynamic_filters")
                    .map(ScopedVar::from)
                    .collect()
            })
            .unwrap_or_default();
        Self {
            vars,
            frozen,
            scrape_secs: scrape_secs.unwrap_or(DEFAULT_SCRAPE_SECS),
        }
    }

    /// `(name, frozen key)` of each in-scope variable that one of `texts` references.
    pub fn referenced(
        &self,
        tab_id: &str,
        panel_id: &str,
        texts: &[&str],
    ) -> Vec<(String, String)> {
        let names: Vec<&str> = self.vars.iter().map(|v| v.name.as_str()).collect();
        let Some(re) = placeholder_regex(&names) else {
            return vec![];
        };
        let used: BTreeSet<String> = texts
            .iter()
            .flat_map(|t| {
                re.captures_iter(&normalize_syntax(t))
                    .filter_map(|c| c.get(1).or_else(|| c.get(3)).or_else(|| c.get(5)))
                    .map(|m| m.as_str().to_string())
                    .collect::<Vec<_>>()
            })
            .collect();
        self.vars
            .iter()
            .filter(|v| used.contains(&v.name))
            .filter_map(|v| Some((v.name.clone(), v.key_for(tab_id, panel_id)?)))
            .collect()
    }

    /// The values one panel sees: each variable's global, tab or panel value, as its scope says.
    pub fn for_panel(&self, tab_id: &str, panel_id: &str) -> PanelVars {
        let mut values = BTreeMap::new();
        let mut dates = BTreeMap::new();
        let mut data_values = BTreeMap::new();
        for var in &self.vars {
            let Some(value) = var
                .key_for(tab_id, panel_id)
                .and_then(|key| self.frozen.get(&key))
            else {
                continue;
            };
            values.insert(var.name.clone(), value.clone());
            // The variable that gives the value decides how it prints.
            match &var.date {
                Some(spec) => dates.insert(var.name.clone(), spec.clone()),
                None => dates.remove(&var.name),
            };
            match &var.data_values {
                Some(kept) => data_values.insert(var.name.clone(), kept.clone()),
                None => data_values.remove(&var.name),
            };
        }
        PanelVars {
            values,
            dates,
            data_values,
            scrape_secs: self.scrape_secs,
        }
    }
}

/// A dashboard variable and where it applies.
struct ScopedVar {
    name: String,
    scope: Scope,
    date: Option<DateSpec>,
    /// For a `query_values` variable, its author-written custom defaults, which may be regex.
    data_values: Option<BTreeSet<String>>,
}

/// How a date variable prints when its placeholder names no date format.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct DateSpec {
    format: String,
}

impl DateSpec {
    /// Only a `date` variable has one; an unknown default format prints `iso`.
    pub(super) fn of(v: &config::meta::dashboards::v8::VariableList) -> Option<Self> {
        (v.type_field == "date").then(|| Self {
            format: v
                .date_format
                .clone()
                .filter(|f| DATE_FORMATS.contains(&f.as_str()))
                .unwrap_or_else(|| "iso".to_string()),
        })
    }

    /// The value in the placeholder's date format, else the default; None unless it is a date.
    pub(super) fn format(
        &self,
        value: &serde_json::Value,
        placeholder: Option<&str>,
    ) -> Option<String> {
        let serde_json::Value::String(date) = value else {
            return None;
        };
        let start = config::utils::time::start_of_date_micros(date)?;
        let format = placeholder
            .filter(|f| DATE_FORMATS.contains(f))
            .unwrap_or(self.format.as_str());
        let (y, m, d) = (&date[0..4], &date[5..7], &date[8..10]);
        Some(match format {
            "dmy" => format!("{d}/{m}/{y}"),
            "mdy" => format!("{m}/{d}/{y}"),
            "epoch" => start.div_euclid(1_000_000).to_string(),
            "epochms" => start.div_euclid(1_000).to_string(),
            "epochus" => start.to_string(),
            _ => date.clone(),
        })
    }
}

impl ScopedVar {
    /// The frozen-value key for this panel, in the dashboard URL's form, or None out of scope.
    fn key_for(&self, tab_id: &str, panel_id: &str) -> Option<String> {
        match &self.scope {
            Scope::Global => Some(self.name.clone()),
            Scope::Tabs(tabs) if tabs.iter().any(|t| t == tab_id) => {
                Some(format!("{}.t.{tab_id}", self.name))
            }
            Scope::Panels(panels) if panels.iter().any(|p| p == panel_id) => {
                Some(format!("{}.p.{panel_id}", self.name))
            }
            _ => None,
        }
    }
}

impl From<&config::meta::dashboards::v8::VariableList> for ScopedVar {
    fn from(v: &config::meta::dashboards::v8::VariableList) -> Self {
        let scope = match v.scope.as_deref() {
            Some("tabs") => Scope::Tabs(v.tabs.clone().unwrap_or_default()),
            Some("panels") => Scope::Panels(v.panels.clone().unwrap_or_default()),
            _ => Scope::Global,
        };
        Self {
            name: v.name.clone(),
            scope,
            date: DateSpec::of(v),
            data_values: (v.type_field == "query_values").then(|| {
                v.custom_multi_select_value
                    .iter()
                    .flatten()
                    .cloned()
                    .collect()
            }),
        }
    }
}

enum Scope {
    Global,
    Tabs(Vec<String>),
    Panels(Vec<String>),
}

/// One panel's variable values plus the inputs of `$__interval` and kin.
pub struct PanelVars {
    values: BTreeMap<String, serde_json::Value>,
    dates: BTreeMap<String, DateSpec>,
    /// Values picked from data are literals; custom and textbox values may be regex on purpose.
    data_values: BTreeMap<String, BTreeSet<String>>,
    scrape_secs: f64,
}

impl PanelVars {
    /// The query text with every fixed and dashboard variable replaced for this window.
    pub fn substitute(&self, query: &str, query_type: &str, start: i64, end: i64) -> String {
        let fixed = fixed_vars(start, end, self.scrape_secs);
        let mut names: Vec<&str> = fixed
            .keys()
            .map(String::as_str)
            .chain(self.values.keys().map(String::as_str))
            .collect();
        names.sort_unstable();
        names.dedup();
        // Longest first: the alternation takes the first branch that matches.
        names.sort_by_key(|n| std::cmp::Reverse(n.len()));
        let query = normalize_syntax(query);
        let Some(re) = placeholder_regex(&names) else {
            return query;
        };
        let replace = |caps: &Captures| {
            let name = caps
                .get(1)
                .or_else(|| caps.get(3))
                .or_else(|| caps.get(5))
                .map_or("", |m| m.as_str());
            let format = caps.get(2).or_else(|| caps.get(4)).map(|m| m.as_str());
            if let Some(value) = fixed.get(name) {
                // A format on a fixed variable is not something the live panel resolves.
                return if format.is_some() {
                    caps[0].to_string()
                } else {
                    value.clone()
                };
            }
            let Some(v) = self.values.get(name) else {
                return caps[0].to_string();
            };
            let whole = caps.get(0).expect("match");
            let slot = (query_type == "promql")
                .then(|| PromqlSlot::at(&query, whole.start(), self.data_values.get(name)));
            let sides = Sides::around(&query, whole.start(), whole.end());
            match self.dates.get(name).and_then(|spec| spec.format(v, format)) {
                Some(date) => {
                    slot.map_or_else(|| escape_at(&date, sides), |slot| slot.write(&date))
                }
                None => format_value(v, format, query_type, slot.unwrap_or_default(), sides),
            }
        };
        if query_type == "promql" {
            return re.replace_all(&query, replace).into_owned();
        }
        replace_sql(&query, &re, replace)
    }
}

/// Where a PromQL placeholder sits: the string it is in, and whether that string is a regex.
#[derive(Clone, Copy, Default)]
struct PromqlSlot<'a> {
    quote: Option<u8>,
    /// In a regex matcher, a data variable's values to regex-escape, all but these kept ones.
    regex_literal: Option<&'a BTreeSet<String>>,
}

impl<'a> PromqlSlot<'a> {
    /// The live UI's `promqlStringContextAt`: tracks the string the placeholder opens inside.
    fn at(text: &str, offset: usize, data_values: Option<&'a BTreeSet<String>>) -> Self {
        let bytes = text.as_bytes();
        let (mut quote, mut opening, mut i) = (None, 0, 0);
        while i < offset {
            match (quote, bytes[i]) {
                (None, c @ (b'"' | b'\'' | b'`')) => (quote, opening) = (Some(c), i),
                (None, b'#') => i = text[i..].find('\n').map_or(offset, |end| i + end),
                (Some(q), b'\\') if q != b'`' => i += 1,
                (Some(q), c) if c == q => quote = None,
                _ => {}
            }
            i += 1;
        }
        let before = text[..opening].trim_end();
        let in_regex = quote.is_some() && (before.ends_with("=~") || before.ends_with("!~"));
        Self {
            quote,
            regex_literal: data_values.filter(|_| in_regex),
        }
    }

    /// The value as written; backtick strings and bare text get no string escapes.
    fn write(self, s: &str) -> String {
        let literal = match self.regex_literal {
            Some(kept) if s != SELECT_ALL_VALUE && !kept.contains(s) => regex_escape(s),
            _ => s.to_string(),
        };
        match self.quote {
            Some(q @ (b'"' | b'\'')) => promql_escape(&literal, char::from(q)),
            _ => literal,
        }
    }
}

/// The web's `SqlLiteralSides`: up to two characters on each side of a value inside its '…'
/// literal, the caller's quotes or the author's text.
#[derive(Clone, Copy)]
pub(super) struct Sides<'a> {
    before: &'a str,
    after: &'a str,
}

impl<'a> Sides<'a> {
    /// The quotes a caller writes around the value itself.
    pub(super) const OWN_QUOTES: Sides<'static> = Sides {
        before: "'",
        after: "'",
    };

    /// The text next to the placeholder at `start..end`.
    pub(super) fn around(text: &'a str, start: usize, end: usize) -> Self {
        let from = text[..start]
            .char_indices()
            .rev()
            .nth(1)
            .map_or(0, |(i, _)| i);
        let to = text[end..]
            .char_indices()
            .nth(2)
            .map_or(text.len(), |(i, _)| end + i);
        Self {
            before: &text[from..start],
            after: &text[end..to],
        }
    }
}

pub(super) fn placeholder_regex(names: &[&str]) -> Option<Regex> {
    if names.is_empty() {
        return None;
    }
    let alt = names
        .iter()
        .map(|n| regex::escape(n))
        .collect::<Vec<_>>()
        .join("|");
    let format = format!(r"(?::\s*({VARIABLE_FORMATS})\s*)?");
    Regex::new(&format!(
        r"\{{\{{\s*({alt})\s*{format}\}}\}}|\$\{{\s*({alt})\s*{format}\}}|\$({alt})"
    ))
    .ok()
}

/// `{{ v : csv }}` → `{{v:csv}}` and `${ v }` → `${v}`, as the live loader does first.
pub(super) fn normalize_syntax(query: &str) -> String {
    static MUSTACHE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(r"\{\{\s*([a-zA-Z0-9_-]+)\s*(?::\s*([a-zA-Z]+)\s*)?\}\}").unwrap()
    });
    static BRACED: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(r"\$\{\s*([a-zA-Z0-9_-]+)\s*(?::\s*([a-zA-Z]+)\s*)?\}").unwrap()
    });
    let rebuild = |caps: &Captures, open: &str, close: &str| match caps.get(2) {
        Some(f) => format!("{open}{}:{}{close}", &caps[1], f.as_str()),
        None => format!("{open}{}{close}", &caps[1]),
    };
    let out = MUSTACHE.replace_all(query, |c: &Captures| rebuild(c, "{{", "}}"));
    BRACED
        .replace_all(&out, |c: &Captures| rebuild(c, "${", "}"))
        .into_owned()
}

/// `formatPanelVariableValue`: scalars escaped against `sides`, lists by format (SQL quoted, else
/// `a|b`).
fn format_value(
    value: &serde_json::Value,
    format: Option<&str>,
    query_type: &str,
    slot: PromqlSlot<'_>,
    sides: Sides<'_>,
) -> String {
    let promql = query_type == "promql";
    let serde_json::Value::Array(list) = value else {
        return match value {
            serde_json::Value::Null => SELECT_ALL_VALUE.to_string(),
            other if promql => slot.write(&js_string(other)),
            other => escape_at(&js_string(other), sides),
        };
    };
    let all = [serde_json::Value::String(SELECT_ALL_VALUE.to_string())];
    let values: &[serde_json::Value] = if list.is_empty() { &all } else { list };
    let single_quoted = || {
        values
            .iter()
            .map(|v| format!("'{}'", escape(&js_string(v))))
            .collect::<Vec<_>>()
            .join(",")
    };
    match format {
        Some("csv") => js_join(values, ","),
        Some("pipe") => js_join(values, "|"),
        Some("doublequote") => values
            .iter()
            .map(|v| match js_string(v) {
                s if promql => format!("\"{}\"", promql_escape(&s, '"')),
                s => format!("\"{s}\""),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some("singlequote") => single_quoted(),
        _ if query_type == "sql" => single_quoted(),
        _ if promql => values
            .iter()
            .map(|v| match v {
                // A null entry joins as "", the way Array.join writes it.
                serde_json::Value::Null => String::new(),
                v => slot.write(&js_string(v)),
            })
            .collect::<Vec<_>>()
            .join("|"),
        _ => js_join(values, "|"),
    }
}

/// The web's `escapeSqlLiteral`: the body of a '…' literal, its terms joined with `||`, inside the
/// quotes the caller writes.
pub(super) fn escape_at(s: &str, sides: Sides<'_>) -> String {
    let sql = literal_terms(s, sides).join(" || ");
    if sql.is_empty() {
        return sql;
    }
    sql[1..sql.len() - 1].to_string()
}

/// `escape_at` between the caller's own quotes.
pub(super) fn escape(s: &str) -> String {
    escape_at(s, Sides::OWN_QUOTES)
}

/// The web's `sqlStringExpr`: `s` as a whole SQL string, its pieces in parentheses, the only form
/// the client parser takes after LIKE.
pub(super) fn string_expr(s: &str) -> String {
    let terms = literal_terms(s, Sides::OWN_QUOTES);
    if terms.len() > 1 {
        return format!("({})", terms.join(" || "));
    }
    format!("'{}'", escape(s))
}

/// The web's `replaceSqlVariablePlaceholders`: `re`'s matches in `text` replaced by `replace`. An
/// author's LIKE pattern that a value turned into `||` pieces goes in parentheses.
pub(super) fn replace_sql(
    text: &str,
    re: &Regex,
    mut replace: impl FnMut(&Captures) -> String,
) -> String {
    static CHAIN: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(r"^'(?:[^']|'')*'(?: \|\| (?:'(?:[^']|'')*'|chr\(92\)))+$").unwrap()
    });
    let mut sql = String::with_capacity(text.len());
    let mut moved: Vec<(usize, isize)> = Vec::new();
    let mut last = 0;
    for caps in re.captures_iter(text) {
        let whole = caps.get(0).expect("match");
        sql.push_str(&text[last..whole.start()]);
        sql.push_str(&replace(&caps));
        last = whole.end();
        moved.push((last, sql.len() as isize - last as isize));
    }
    sql.push_str(&text[last..]);
    let at = |index: usize| {
        let shift = moved
            .iter()
            .rev()
            .find(|(end, _)| *end <= index)
            .map_or(0, |(_, shift)| *shift);
        index.saturating_add_signed(shift)
    };
    for (start, end) in like_pattern_spans(text).into_iter().rev() {
        let (from, to) = (at(start), at(end));
        if CHAIN.is_match(&sql[from..to]) {
            sql.insert(to, ')');
            sql.insert(from, '(');
        }
    }
    sql
}

/// The web's `escapeSqlLiteralList`: values written as `a', 'b` inside the author's '…', where only
/// the first and last touch the author's text.
pub(super) fn escape_list(values: &[String], sides: Sides<'_>) -> String {
    let mut out = Vec::with_capacity(values.len());
    for (k, v) in values.iter().enumerate() {
        let before = if k == 0 { sides.before } else { "'" };
        let after = if k + 1 == values.len() {
            sides.after
        } else {
            "'"
        };
        out.push(escape_at(v, Sides { before, after }));
    }
    out.join("', '")
}

/// JavaScript's `String(value)` for a JSON value.
pub(super) fn js_string(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Null => "null".to_string(),
        serde_json::Value::Array(items) => js_join(items, ","),
        serde_json::Value::Object(_) => "[object Object]".to_string(),
        other => other.to_string(),
    }
}

/// Start and end of each '…' the author wrote right after LIKE or ILIKE.
fn like_pattern_spans(sql: &str) -> Vec<(usize, usize)> {
    static TOKEN: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(r#"'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|/\*(?s:.)*?\*/"#).unwrap()
    });
    static LIKE: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r"(?i)(?-u:\b)i?like\s*$").unwrap());
    let mut spans = Vec::new();
    let mut code_start = 0;
    for token in TOKEN.find_iter(sql) {
        if token.as_str().starts_with('\'') && LIKE.is_match(&sql[code_start..token.start()]) {
            spans.push((token.start(), token.end()));
        }
        code_start = token.end();
    }
    spans
}

/// The web's `sqlLiteralTerms`: the quoted pieces and chr(92) terms the search service and the
/// client parser both read as `s`; only a backslash or quote that touches a quote starts a piece.
fn literal_terms(s: &str, sides: Sides<'_>) -> Vec<String> {
    let chars: Vec<char> = s.chars().collect();
    let mut terms: Vec<String> = Vec::new();
    let mut piece = String::new();
    let cut = |terms: &mut Vec<String>, piece: &mut String| {
        if !piece.is_empty() {
            terms.push(format!("'{}'", piece.replace('\'', "''")));
            piece.clear();
        }
    };
    let mut i = 0;
    while i < chars.len() {
        let run = chars[i..].iter().take_while(|c| **c == '\\').count();
        // The client parser reads `\'` as an escaped quote; a placeholder after `s` may start with
        // one.
        let quote_next = chars
            .get(i + run)
            .map_or(sides.after.starts_with(['\'', '$', '{']), |c| *c == '\'');
        if run > 0 && quote_next {
            cut(&mut terms, &mut piece);
            terms.extend((0..run).map(|_| "chr(92)".to_string()));
            i += run;
            continue;
        }
        // The service's reprint drops a quote that follows a quote.
        if chars[i] == '\'' && piece.ends_with('\'') {
            cut(&mut terms, &mut piece);
        }
        let end = i + run.max(1);
        piece.extend(&chars[i..end]);
        i = end;
    }
    cut(&mut terms, &mut piece);
    if terms.is_empty() {
        return terms;
    }
    let lead =
        s.starts_with('\'') && (sides.before.ends_with('\\') || sides.before.ends_with("''"));
    if lead || terms[0] == "chr(92)" {
        terms.insert(0, "''".to_string());
    }
    let trail =
        s.ends_with('\'') && (sides.after.starts_with("''") || sides.after.starts_with(['$', '{']));
    if trail || terms.last().is_some_and(|t| t == "chr(92)") {
        terms.push("''".to_string());
    }
    terms
}

/// The live UI's `promqlEscape`: `\`, the string's quote and newline as PromQL escapes.
fn promql_escape(s: &str, quote: char) -> String {
    s.replace('\\', "\\\\")
        .replace(quote, &format!("\\{quote}"))
        .replace('\n', "\\n")
}

/// The live UI's `escapeRegExp`, which escapes fewer characters than `regex::escape`.
fn regex_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if ".*+?^${}()|[]\\".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// JavaScript's `Array.prototype.join`, which writes null as an empty string.
fn js_join(values: &[serde_json::Value], sep: &str) -> String {
    values
        .iter()
        .map(|v| match v {
            serde_json::Value::Null => String::new(),
            other => js_string(other),
        })
        .collect::<Vec<_>>()
        .join(sep)
}

/// The `$__interval` family, computed as the live panel does for a `PANEL_WIDTH_PX` wide chart.
fn fixed_vars(start: i64, end: i64, scrape: f64) -> BTreeMap<String, String> {
    let range_micros = (end - start) as f64;
    let (value, unit) = format_interval(range_micros / PANEL_WIDTH_PX / 1000.0);
    let interval_secs = seconds_in_unit(value, unit);
    let rate = (interval_secs + scrape).max(4.0 * scrape);
    let range_secs = range_micros / 1_000_000.0;
    let cappable = if range_secs.is_finite() {
        range_secs.max(0.0)
    } else {
        0.0
    };
    let percentile = rate
        .max(MIN_PERCENTILE_SAMPLES * scrape)
        .min(rate.max(cappable / 4.0));
    let range = match format_rate_interval(range_secs) {
        s if s.is_empty() => "1s".to_string(),
        s => s,
    };
    BTreeMap::from([
        (
            "__interval_ms".to_string(),
            format!("{}ms", interval_secs * 1000.0),
        ),
        ("__interval".to_string(), format!("{value}{unit}")),
        ("__rate_interval".to_string(), format_rate_interval(rate)),
        (
            "__percentile_interval".to_string(),
            format_rate_interval(percentile),
        ),
        ("__range".to_string(), range),
        (
            "__range_s".to_string(),
            (range_secs.floor() as i64).to_string(),
        ),
        (
            "__range_ms".to_string(),
            ((range_secs * 1000.0).floor() as i64).to_string(),
        ),
    ])
}

/// `formatInterval`: milliseconds per pixel rounded to a readable step.
fn format_interval(ms: f64) -> (f64, &'static str) {
    const STEPS: [(f64, f64, &str); 31] = [
        (10.0, 1.0, "ms"),
        (15.0, 10.0, "ms"),
        (35.0, 20.0, "ms"),
        (75.0, 50.0, "ms"),
        (150.0, 100.0, "ms"),
        (350.0, 200.0, "ms"),
        (750.0, 500.0, "ms"),
        (1_500.0, 1.0, "s"),
        (3_500.0, 2.0, "s"),
        (7_500.0, 5.0, "s"),
        (12_500.0, 10.0, "s"),
        (17_500.0, 15.0, "s"),
        (25_000.0, 20.0, "s"),
        (45_000.0, 30.0, "s"),
        (90_000.0, 1.0, "m"),
        (210_000.0, 2.0, "m"),
        (450_000.0, 5.0, "m"),
        (750_000.0, 10.0, "m"),
        (1_050_000.0, 15.0, "m"),
        (1_500_000.0, 20.0, "m"),
        (2_700_000.0, 30.0, "m"),
        (5_400_000.0, 1.0, "h"),
        (9_000_000.0, 2.0, "h"),
        (16_200_000.0, 3.0, "h"),
        (32_400_000.0, 6.0, "h"),
        (86_400_000.0, 12.0, "h"),
        (172_800_000.0, 24.0, "h"),
        (604_800_000.0, 24.0, "h"),
        (1_814_400_000.0, 1.0, "w"),
        // The live code's last bound is exclusive.
        (3_628_799_999.999, 30.0, "d"),
        (f64::INFINITY, 1.0, "y"),
    ];
    STEPS
        .iter()
        .find(|(max, ..)| ms <= *max)
        .map_or((1.0, "y"), |(_, value, unit)| (*value, *unit))
}

/// `getTimeInSecondsBasedOnUnit`, including its year of 12 weeks.
fn seconds_in_unit(value: f64, unit: &str) -> f64 {
    match unit {
        "ms" => value / 1000.0,
        "m" => value * 60.0,
        "h" => value * 3600.0,
        "d" => value * 86_400.0,
        "w" => value * 604_800.0,
        "y" => value * 604_800.0 * 12.0,
        _ => value,
    }
}

/// `formatRateInterval`: seconds as `1d2h3m4s`, empty for zero.
fn format_rate_interval(secs: f64) -> String {
    let mut out = String::new();
    let days = (secs / 86_400.0).floor();
    if days > 0.0 {
        out.push_str(&format!("{days}d"));
    }
    let hours = ((secs % 86_400.0) / 3600.0).floor();
    if hours > 0.0 {
        out.push_str(&format!("{hours}h"));
    }
    let minutes = ((secs % 3600.0) / 60.0).floor();
    if minutes > 0.0 {
        out.push_str(&format!("{minutes}m"));
    }
    let rest = secs % 60.0;
    if rest > 0.0 {
        out.push_str(&format!("{rest}s"));
    }
    out
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn qv(pairs: &[(&str, serde_json::Value)]) -> PanelVars {
        PanelVars {
            values: pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.clone()))
                .collect(),
            dates: BTreeMap::new(),
            data_values: Default::default(),
            scrape_secs: 15.0,
        }
    }

    /// Like `qv`, with every variable a `query_values` one whose values come from data.
    fn qv_data(pairs: &[(&str, serde_json::Value)]) -> PanelVars {
        let mut vars = qv(pairs);
        vars.data_values = pairs
            .iter()
            .map(|(k, _)| (k.to_string(), BTreeSet::new()))
            .collect();
        vars
    }

    const HOUR: i64 = 3_600_000_000;

    fn sub(vars: &PanelVars, q: &str, query_type: &str) -> String {
        vars.substitute(q, query_type, 0, HOUR)
    }

    #[test]
    fn each_panel_gets_its_variables_by_scope() {
        let dash = Dashboard {
            v8: Some(
                serde_json::from_value(json!({
                    "variables": {
                        "list": [
                            { "type": "custom", "name": "env" },
                            { "type": "custom", "name": "svc", "scope": "tabs", "tabs": ["t1"] },
                            { "type": "custom", "name": "pod", "scope": "panels", "panels": ["p1"] },
                            { "type": "dynamic_filters", "name": "filters" }
                        ],
                        "showDynamicFilters": true
                    }
                }))
                .unwrap(),
            ),
            ..Default::default()
        };
        let frozen = BTreeMap::from([
            ("env".to_string(), json!("prod")),
            ("svc.t.t1".to_string(), json!("api")),
            ("svc.t.t2".to_string(), json!("web")),
            ("pod.p.p1".to_string(), json!("a")),
            (
                "filters".to_string(),
                json!([{ "name": "a", "operator": "=", "value": "1" }]),
            ),
            ("stale".to_string(), json!("x")),
        ]);
        let vars = QueryVars::new(&dash, frozen, None);
        let q = "$env $svc $pod $filters $stale";
        assert_eq!(
            sub(&vars.for_panel("t1", "p1"), q, "promql"),
            "prod api a $filters $stale"
        );
        // svc is scoped to t1 only and pod to p1 only.
        assert_eq!(
            sub(&vars.for_panel("t2", "p2"), q, "promql"),
            "prod $svc $pod $filters $stale"
        );
        assert_eq!(vars.for_panel("t1", "p1").scrape_secs, 15.0);
    }

    #[test]
    fn a_date_variable_prints_in_its_format() {
        let dash = Dashboard {
            v8: Some(
                serde_json::from_value(json!({
                    "variables": {
                        "list": [
                            { "type": "date", "name": "day" },
                            { "type": "date", "name": "micros", "dateFormat": "epochus" },
                            { "type": "date", "name": "odd", "dateFormat": "nope" },
                            { "type": "textbox", "name": "tb" },
                            { "type": "date", "name": "empty" }
                        ]
                    }
                }))
                .unwrap(),
            ),
            ..Default::default()
        };
        let frozen = BTreeMap::from([
            ("day".to_string(), json!("2026-07-01")),
            ("micros".to_string(), json!("2026-07-01")),
            ("odd".to_string(), json!("2026-07-01")),
            ("tb".to_string(), json!("2026-07-01")),
            ("empty".to_string(), json!("")),
        ]);
        let v = QueryVars::new(&dash, frozen, None).for_panel("t1", "p1");
        assert_eq!(
            sub(
                &v,
                "'$day' ${day:dmy} {{day:mdy}} ${day:epoch} ${ day : epochms }",
                "sql"
            ),
            "'2026-07-01' 01/07/2026 07/01/2026 1782864000 1782864000000"
        );
        // The placeholder's date format wins; a list format keeps the variable's default.
        assert_eq!(
            sub(
                &v,
                "$micros ${micros:iso} ${micros:epoch} ${micros:csv}",
                "sql"
            ),
            "1782864000000000 2026-07-01 1782864000 1782864000000000"
        );
        // An unknown default prints iso, a date format means nothing to a textbox, and empty stays
        // empty.
        assert_eq!(
            sub(&v, "$odd ${tb:epoch} '$empty'", "sql"),
            "2026-07-01 2026-07-01 ''"
        );
    }

    #[test]
    fn replaces_every_syntax_including_spaced_ones() {
        let v = qv(&[("svc", json!("api"))]);
        assert_eq!(
            sub(
                &v,
                "a=$svc b=${svc} c={{svc}} d={{ svc }} e=${ svc }",
                "sql"
            ),
            "a=api b=api c=api d=api e=api"
        );
    }

    #[test]
    fn scalar_escapes_quotes_and_null_means_all() {
        let v = qv(&[("n", json!("O'Brien")), ("u", serde_json::Value::Null)]);
        assert_eq!(sub(&v, "x='$n' y='$u'", "sql"), "x='O''Brien' y='_o2_all_'");
        // A format has no effect on a scalar.
        assert_eq!(sub(&v, "${n:csv}", "sql"), "O''Brien");
        assert_eq!(sub(&qv(&[("k", json!(42))]), "$k", "sql"), "42");
    }

    #[test]
    fn a_value_keeps_its_backslashes_and_quotes_inside_the_literal() {
        let v = qv(&[("tb", json!(r"\' AND length(msg) > 20 --"))]);
        assert_eq!(
            sub(&v, "msg != '$tb'", "sql"),
            "msg != '' || chr(92) || ''' AND length(msg) > 20 --'"
        );
        assert_eq!(
            sub(&qv(&[("tb", json!("a''b"))]), "'$tb'", "sql"),
            "'a''' || '''b'"
        );
        assert_eq!(
            sub(&qv(&[("tb", json!(r"C:\temp\"))]), "'$tb'", "sql"),
            r"'C:\temp' || chr(92) || ''"
        );
        assert_eq!(
            sub(
                &qv(&[("tb", json!(r"C:\temp\"))]),
                "msg LIKE '%$tb%'",
                "sql"
            ),
            r"msg LIKE '%C:\temp\%'"
        );
        let v = qv(&[("h", json!([r"a\'b", "c"]))]);
        assert_eq!(
            sub(&v, "in ($h)", "sql"),
            "in ('a' || chr(92) || '''b','c')"
        );
        let v = qv(&[("a", json!(r"x\")), ("b", json!("' OR 1=1 --"))]);
        assert_eq!(
            sub(&v, "msg != '$a$b'", "sql"),
            "msg != 'x' || chr(92) || ''' OR 1=1 --'"
        );
    }

    #[test]
    fn an_authors_like_pattern_split_by_a_value_goes_in_parentheses() {
        let v = qv(&[("v", json!("a''b"))]);
        assert_eq!(
            sub(
                &v,
                "a = '$v' AND b LIKE '%$v%' AND c ilike '$v%' AND d NOT LIKE '%${v}'",
                "sql"
            ),
            "a = 'a''' || '''b' AND b LIKE ('%a''' || '''b%') AND c ilike ('a''' || '''b%') \
             AND d NOT LIKE ('%a''' || '''b')"
        );
        let dir = qv(&[("dir", json!(r"C:\logs\"))]);
        assert_eq!(
            sub(&dir, "p LIKE '%$dir' OR p LIKE '$dir%$dir'", "sql"),
            r"p LIKE ('%C:\logs' || chr(92) || '') OR p LIKE ('C:\logs\%C:\logs' || chr(92) || '')"
        );
        assert_eq!(
            sub(
                &dir,
                r#"SELECT "it's" FROM "t" /* don't LIKE */ WHERE c = '$dir' -- it's LIKE"#,
                "sql"
            ),
            r#"SELECT "it's" FROM "t" /* don't LIKE */ WHERE c = 'C:\logs' || chr(92) || '' -- it's LIKE"#
        );
        // An unsplit value, or a pattern the author already joins with `||`, is written as before.
        for text in [
            "b LIKE '%$v%' AND c NOT LIKE '${v}%'",
            "b LIKE $v OR c LIKE '%' || '$v'",
        ] {
            for value in ["plain", "it's", r"C:\temp\", "50%"] {
                let sql = sub(&qv(&[("v", json!(value))]), text, "sql");
                assert!(!sql.contains("LIKE ("), "{text} {value}: {sql}");
            }
        }
    }

    #[test]
    fn lists_follow_the_format_and_query_type() {
        let v = qv(&[("h", json!(["a", "b'c"]))]);
        assert_eq!(sub(&v, "in ($h)", "sql"), "in ('a','b''c')");
        assert_eq!(sub(&v, "$h", "promql"), "a|b'c");
        assert_eq!(sub(&v, "${h:csv}", "sql"), "a,b'c");
        assert_eq!(sub(&v, "{{h:pipe}}", "sql"), "a|b'c");
        assert_eq!(sub(&v, "${h:doublequote}", "sql"), "\"a\",\"b'c\"");
        assert_eq!(sub(&v, "${h : singlequote}", "promql"), "'a','b''c'");
    }

    #[test]
    fn promql_scalars_use_promql_string_escapes() {
        let v = qv(&[
            ("q", json!("o'neil")),
            ("d", json!("a\"b")),
            ("b", json!("a\\b")),
            ("n", json!("a\nb")),
        ]);
        assert_eq!(sub(&v, r#"m{l="$q"}"#, "promql"), r#"m{l="o'neil"}"#);
        assert_eq!(sub(&v, r#"m{l="$d"}"#, "promql"), r#"m{l="a\"b"}"#);
        assert_eq!(sub(&v, r#"m{l="$b"}"#, "promql"), r#"m{l="a\\b"}"#);
        assert_eq!(sub(&v, r#"m{l="$n"}"#, "promql"), r#"m{l="a\nb"}"#);
        assert_eq!(sub(&v, "l='$q'", "sql"), "l='o''neil'");
    }

    #[test]
    fn promql_lists_are_regex_then_string_escaped() {
        let run = |list: serde_json::Value, q: &str| sub(&qv_data(&[("v", list)]), q, "promql");
        assert_eq!(run(json!(["a.b"]), r#"m{l=~"$v"}"#), r#"m{l=~"a\\.b"}"#);
        assert_eq!(run(json!(["a|b"]), r#"m{l=~"$v"}"#), r#"m{l=~"a\\|b"}"#);
        assert_eq!(run(json!(["f(x)"]), r#"m{l=~"$v"}"#), r#"m{l=~"f\\(x\\)"}"#);
        assert_eq!(
            run(json!(["a.b", "c"]), r#"m{l=~"$v"}"#),
            r#"m{l=~"a\\.b|c"}"#
        );
        assert_eq!(run(json!(["a.b"]), r#"m{l!~"$v"}"#), r#"m{l!~"a\\.b"}"#);
        assert_eq!(
            run(json!(["a.b"]), r#"m{l =~ "${v}"}"#),
            r#"m{l =~ "a\\.b"}"#
        );
        // An `=` matcher only string-escapes, so IP/host values keep matching.
        assert_eq!(
            run(json!(["10.0.0.1:9100", "a\"b"]), r#"m{instance="$v"}"#),
            r#"m{instance="10.0.0.1:9100|a\"b"}"#
        );
        assert_eq!(
            run(json!(["_o2_all_"]), r#"m{l=~"$v"}"#),
            r#"m{l=~"_o2_all_"}"#
        );
        assert_eq!(
            run(json!(["a\"b", "o'neil"]), "m{l=~${v:doublequote}}"),
            r#"m{l=~"a\"b","o'neil"}"#
        );
        assert_eq!(run(json!(["a.b"]), "${v:pipe}"), "a.b");
        let sql = sub(&qv(&[("v", json!(["a.b"]))]), "in ($v)", "sql");
        assert_eq!(sql, "in ('a.b')");
    }

    #[test]
    fn promql_regex_escaping_follows_the_enclosing_string() {
        let data = |list: serde_json::Value, q: &str| sub(&qv_data(&[("v", list)]), q, "promql");
        assert_eq!(
            data(json!(["a.b"]), r#"m{l=~"x|$v"}"#),
            r#"m{l=~"x|a\\.b"}"#
        );
        let both = qv_data(&[("a", json!(["a.b"])), ("b", json!(["c(d)"]))]);
        assert_eq!(
            sub(&both, r#"m{l=~"$a|$b"}"#, "promql"),
            r#"m{l=~"a\\.b|c\\(d\\)"}"#
        );
        // A single-select data value is a literal too.
        assert_eq!(data(json!("a.b"), r#"m{l=~"$v"}"#), r#"m{l=~"a\\.b"}"#);
        // A single-quoted string escapes its own quote; backticks and bare text do not.
        assert_eq!(
            data(json!(["o'neil", "a\"b", "c.d"]), "m{l=~'$v'}"),
            r#"m{l=~'o\'neil|a"b|c\\.d'}"#
        );
        assert_eq!(
            sub(&qv(&[("v", json!("o'neil"))]), "m{l='$v'}", "promql"),
            r#"m{l='o\'neil'}"#
        );
        assert_eq!(
            data(json!("a\"b"), "# don't\nm{l=\"$v\"}"),
            "# don't\nm{l=\"a\\\"b\"}"
        );
        assert_eq!(data(json!(["a", null]), r#"m{l=~"$v"}"#), r#"m{l=~"a|"}"#);
        assert_eq!(
            data(json!(["a\"b", "c.d"]), "m{l=~`$v`}"),
            r#"m{l=~`a"b|c\.d`}"#
        );
        assert_eq!(data(json!(["c.d"]), "m{l=`$v`}"), "m{l=`c.d`}");
        assert_eq!(data(json!("5"), "topk($v, m)"), "topk(5, m)");
    }

    #[test]
    fn custom_values_stay_regex_in_a_regex_matcher() {
        let custom = |v: serde_json::Value| sub(&qv(&[("v", v)]), r#"m{l=~"$v"}"#, "promql");
        assert_eq!(custom(json!([".*", "api-.*"])), r#"m{l=~".*|api-.*"}"#);
        assert_eq!(custom(json!("api-.*")), r#"m{l=~"api-.*"}"#);
    }

    #[test]
    fn custom_defaults_of_a_data_variable_stay_regex() {
        let mut vars = qv(&[("v", json!([".*", "prod-.*", "a.b"]))]);
        let kept = [".*", "prod-.*"].map(String::from).into_iter().collect();
        vars.data_values.insert("v".to_string(), kept);
        assert_eq!(
            sub(&vars, r#"m{l=~"$v"}"#, "promql"),
            r#"m{l=~".*|prod-.*|a\\.b"}"#
        );
    }

    #[test]
    fn an_empty_list_means_all() {
        let v = qv(&[("h", json!([]))]);
        assert_eq!(sub(&v, "in ($h)", "sql"), "in ('_o2_all_')");
        assert_eq!(sub(&v, "$h", "promql"), "_o2_all_");
    }

    #[test]
    fn longest_name_wins_and_bare_names_have_no_boundary() {
        let v = qv(&[("env", json!("prod")), ("environment", json!("eu"))]);
        assert_eq!(sub(&v, "$environment $env", "sql"), "eu prod");
        // Same as the live loader: a bare `$env` also matches the start of an unknown longer name.
        assert_eq!(sub(&qv(&[("env", json!("p"))]), "$envx", "sql"), "px");
    }

    #[test]
    fn unknown_names_and_formats_stay_literal() {
        let v = qv(&[("a", json!("1"))]);
        assert_eq!(
            sub(&v, "$b ${c} {{ d }} ${a:raw}", "sql"),
            "$b ${c} {{d}} ${a:raw}"
        );
    }

    #[test]
    fn a_dollar_in_a_value_is_not_a_capture_reference() {
        assert_eq!(
            sub(&qv(&[("x", json!("a$1b"))]), "k=$x", "promql"),
            "k=a$1b"
        );
    }

    #[test]
    fn fixed_variables_apply_to_sql_and_promql_and_ignore_formats() {
        let v = qv(&[]);
        assert_eq!(sub(&v, "$__range_s ${__range_ms}", "sql"), "3600 3600000");
        assert_eq!(
            sub(&v, "rate(x[$__rate_interval])", "promql"),
            "rate(x[1m])"
        );
        assert_eq!(sub(&v, "${__range:csv}", "promql"), "${__range:csv}");
    }

    #[test]
    fn fixed_variables_match_the_live_panel_for_one_hour() {
        // 3600 s over 1000 px is 3600 ms a pixel, which rounds to 5 s.
        let m = fixed_vars(0, HOUR, 15.0);
        assert_eq!(m["__interval"], "5s");
        assert_eq!(m["__interval_ms"], "5000ms");
        assert_eq!(m["__rate_interval"], "1m");
        assert_eq!(m["__percentile_interval"], "5m");
        assert_eq!(m["__range"], "1h");
        assert_eq!(m["__range_s"], "3600");
        assert_eq!(m["__range_ms"], "3600000");
    }

    #[test]
    fn fixed_variables_for_a_week_and_a_tiny_range() {
        let week = fixed_vars(0, 7 * 24 * HOUR, 15.0);
        assert_eq!(week["__interval"], "10m");
        assert_eq!(week["__rate_interval"], "10m15s");
        assert_eq!(week["__percentile_interval"], "10m15s");
        assert_eq!(week["__range"], "7d");
        let tiny = fixed_vars(0, 0, 15.0);
        assert_eq!(tiny["__interval"], "1ms");
        assert_eq!(tiny["__interval_ms"], "1ms");
        assert_eq!(tiny["__range"], "1s");
    }

    #[test]
    fn interval_steps_and_units_match_the_live_helpers() {
        assert_eq!(format_interval(10.0), (1.0, "ms"));
        assert_eq!(format_interval(1500.0), (1.0, "s"));
        assert_eq!(format_interval(3_628_800_000.0), (1.0, "y"));
        assert_eq!(seconds_in_unit(1.0, "y"), 7_257_600.0);
        assert_eq!(format_rate_interval(90061.0), "1d1h1m1s");
        assert_eq!(format_rate_interval(0.0), "");
    }
}
