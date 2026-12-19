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

//! The custom-kind template renderer: a pure string rewrite over a
//! [`NotificationContext`].
//!
//! This is the path every existing customer's alert notification goes through,
//! so it is locked byte-for-byte by the golden corpus at the bottom of this
//! file. The substitution ORDER is load-bearing — most notably group labels
//! substitute last, which is the only thing stopping a pod named
//! `{alert_name}` from being expanded by a later pass.

use config::{meta::alerts::notification_kind::NotificationKind, utils::json::Value};

use super::context::NotificationContext;

/// Render `tpl` against `ctx`. Pure: no I/O, no clock, no DB.
pub fn apply_custom_template(tpl: &str, ctx: &NotificationContext, is_email: bool) -> String {
    render_custom(tpl, ctx, is_email, false)
}

/// Render a stored Custom template. An unchanged shipped prebuilt body also escapes alert values,
/// so an alert named `cpu "high"` still sends valid JSON. Any body a user wrote or edited keeps
/// the raw insert, because it may place a value outside a JSON string.
pub fn apply_template_body(
    template: &config::meta::destinations::Template,
    ctx: &NotificationContext,
    is_email: bool,
) -> String {
    let shipped = config::prebuilt_loader::is_shipped_prebuilt_body(&template.name, &template.body);
    let body = render_custom(&template.body, ctx, is_email, shipped);
    with_missing_sites_note(body, &template.body, ctx, is_email)
}

fn render_custom(
    tpl: &str,
    ctx: &NotificationContext,
    is_email: bool,
    escape_alert: bool,
) -> String {
    // Another kind's names and text are free (a downtime "deploy" <db>), so a JSON body escapes
    // them as it escapes attributes; plain text such as an SNS message gets them as written.
    let json_body =
        (ctx.kind != NotificationKind::Alert || escape_alert) && !is_email && looks_like_json(tpl);
    // A modifier matches and parses the value, so it must see it unescaped in an email too.
    let raw_ctx = (is_email && ctx.render_hints.escape_email_attributes).then(|| {
        let mut raw = ctx.clone();
        raw.render_hints.escape_email_attributes = false;
        raw
    });
    let lookup_ctx = raw_ctx.as_ref().unwrap_or(ctx);
    let prepared = super::modifiers::prepare_modifiers(
        tpl,
        |field| {
            let placeholder = format!("{{{field}}}");
            // A modifier escapes its own output for a non-email body, so it starts from the raw
            // value.
            let value = apply_custom_template_plain(&placeholder, lookup_ctx, is_email, false);
            (value != placeholder).then_some(value)
        },
        |field| {
            ctx.row_columns.iter().any(|(key, _)| key == field)
                || ctx.context_attributes.iter().any(|(key, _)| key == field)
                || ctx.metadata.iter().any(|(key, _)| key == field)
                || field.strip_prefix("group.").is_some_and(|name| {
                    ctx.group_labels
                        .as_ref()
                        .is_some_and(|labels| labels.contains_key(name))
                })
        },
        is_email,
    );
    prepared.finish(apply_custom_template_plain(
        &prepared.template,
        ctx,
        is_email,
        json_body,
    ))
}

/// A partial firing's body names its missing sites even when the template shows neither variable;
/// a JSON object's top-level `missing_sites` holds the real list, other JSON is sent as rendered.
fn with_missing_sites_note(
    body: String,
    template: &str,
    ctx: &NotificationContext,
    is_email: bool,
) -> String {
    let Some(note) = ctx.missing_sites_line() else {
        return body;
    };
    if template.contains("{missing_sites}") {
        return body;
    }
    let described = template.contains("{alert_description}");
    if looks_like_json(&body) || serde_json::from_str::<Value>(&body).is_ok() {
        return with_missing_sites_field(body, &ctx.render_hints.missing_sites, described);
    }
    if described {
        return body;
    }
    if !is_email {
        return format!("{body}\n{note}");
    }
    let note = format!("<p>{}</p>", html_escape(&note));
    match body.to_ascii_lowercase().rfind("</body>") {
        Some(at) => format!("{}{note}{}", &body[..at], &body[at..]),
        None => format!("{body}{note}"),
    }
}

/// A JSON object body whose `missing_sites` is set to `sites`; a body that already names them in
/// its description keeps its shape unless it carries a stale `missing_sites` of its own.
fn with_missing_sites_field(body: String, sites: &[String], described: bool) -> String {
    let Ok(Value::Object(mut object)) = serde_json::from_str::<Value>(&body) else {
        return body;
    };
    if described && !object.contains_key("missing_sites") {
        return body;
    }
    object.insert("missing_sites".to_string(), Value::from(sites.to_vec()));
    serde_json::to_string(&object).unwrap_or(body)
}

/// A JSON object or array body; a placeholder such as `{alert_name}` also opens with a brace.
fn looks_like_json(tpl: &str) -> bool {
    let mut chars = tpl.trim_start().chars();
    match chars.next() {
        // `[prod] {alert_name}` is text; an array opens with a value.
        Some('[') => {
            let rest = chars.as_str().trim_start();
            let literal = ["null", "true", "false"].iter().any(|word| {
                rest.strip_prefix(word).is_some_and(|after| {
                    !after.starts_with(|c: char| c.is_alphanumeric() || c == '_')
                })
            });
            literal
                || matches!(
                    rest.chars().next(),
                    Some('{' | '"' | '[' | ']' | '-' | '0'..='9')
                )
        }
        Some('{') => matches!(chars.find(|c| !c.is_whitespace()), Some('"' | '}')),
        _ => false,
    }
}

pub(crate) fn apply_custom_template_plain(
    tpl: &str,
    ctx: &NotificationContext,
    is_email: bool,
    escape: bool,
) -> String {
    let evaluation_timestamp = ctx.alert_trigger_time;
    let evaluation_timestamp_millis = evaluation_timestamp / 1000;
    let evaluation_timestamp_seconds = evaluation_timestamp_millis / 1000;
    let rows_tpl_val: &[Value] = &ctx.rows_tpl_val;

    // Alerts never set the email hint, so their email bodies keep the raw insert.
    let html = is_email && ctx.render_hints.escape_email_attributes;
    let esc = |v: &str| -> String {
        if escape {
            json_string_contents(v)
        } else if html {
            html_escape(v)
        } else {
            v.to_string()
        }
    };
    // D20: only an anomaly send owns `{chart_url}`; another kind keeps the literal token.
    let charted;
    let tpl = if ctx.kind == NotificationKind::Anomaly {
        charted = tpl.replace(
            "{chart_url}",
            &esc(ctx.chart_url.as_deref().unwrap_or_default()),
        );
        charted.as_str()
    } else {
        tpl
    };
    let mut resp = tpl
        // Newer tokens run first so a value inserted below is never re-scanned for them.
        .replace("{alert_url_label}", &esc(&ctx.alert_url_label))
        .replace("{alert_detail_url}", &esc(&ctx.alert_detail_url))
        .replace("{alert_detail_label}", &esc(&ctx.alert_detail_label))
        .replace("{notification_kind}", ctx.kind.as_str())
        .replace("{notification_event}", ctx.event.as_str())
        .replace("{notification_kind_label}", ctx.kind.label())
        .replace(
            "{notification_event_label}",
            ctx.kind.event_label(ctx.event),
        )
        .replace("{status_dot}", super::resolve::status_dot(ctx))
        .replace("{status_color}", super::resolve::status_color(ctx))
        .replace(
            "{alert_level_label}",
            &super::resolve::level_label(&ctx.alert_level),
        )
        .replace(
            "{alert_trigger_time_utc}",
            &super::resolve::utc_stamp(ctx.alert_trigger_time),
        )
        .replace("{cluster_name}", &esc(&ctx.cluster_name))
        .replace("{org_name}", &esc(&ctx.org_name))
        .replace("{stream_type}", &esc(&ctx.stream_type))
        .replace("{stream_name}", &esc(&ctx.stream_name))
        .replace("{alert_name}", &esc(&ctx.alert_name))
        .replace("{alert_type}", &esc(&ctx.alert_type))
        .replace("{alert_period}", &esc(&ctx.alert_period))
        .replace("{alert_operator}", &esc(&ctx.alert_operator))
        .replace("{alert_threshold}", &esc(&ctx.alert_threshold))
        .replace("{alert_count}", &esc(&ctx.alert_count))
        .replace("{alert_agg_value}", &esc(&ctx.alert_agg_value))
        // Multi-level threshold variables (alerts_2.md T-5). `{alert_level}` is
        // what lets a template branch warning vs critical wording — per-level
        // DESTINATIONS are Phase 4; v1 routing is template-side.
        .replace("{alert_level}", &esc(&ctx.alert_level))
        // `firing` / `resolved` (openobserve#6751). One template, both states.
        .replace("{alert_status}", &esc(&ctx.alert_status))
        // The key that pairs a resolve with its trigger. Empty when the alert
        // does not notify on recovery, which is when nothing will resolve.
        .replace(
            "{episode_id}",
            &esc(ctx.episode_id.as_deref().unwrap_or_default()),
        )
        .replace("{recovery_reason}", &esc(&ctx.recovery_reason))
        .replace(
            "{missing_sites}",
            &esc(&ctx.render_hints.missing_sites.join(", ")),
        )
        // Feature 2 (PT-4 / PT-9). Scope is DESTINATION TEMPLATES ONLY (D25):
        // incident notifications build custom JSON and workflows carry
        // hard-coded metadata; neither is wired here in v1. Unset priority and
        // empty tags render as "" rather than "P0"/"null", so a template that
        // interpolates them unconditionally still produces clean output.
        .replace("{alert_priority}", &esc(&ctx.alert_priority))
        .replace("{alert_tags}", &esc(&ctx.alert_tags))
        .replace("{alert_threshold_crit}", &esc(&ctx.alert_threshold_crit))
        .replace("{alert_threshold_warn}", &esc(&ctx.alert_threshold_warn))
        // Legacy alias for `{alert_threshold_warn}` — now family-aware too;
        // previously it always read the count-family warning.
        .replace("{alert_warning_threshold}", &esc(&ctx.alert_threshold_warn))
        .replace("{alert_start_time}", &esc(&ctx.alert_start_time))
        .replace("{alert_end_time}", &esc(&ctx.alert_end_time))
        .replace(
            "{alert_start_time_millis}",
            &esc(&ctx.alert_start_time_millis),
        )
        .replace("{alert_end_time_millis}", &esc(&ctx.alert_end_time_millis))
        .replace("{alert_url}", &esc(&ctx.alert_url))
        .replace("{alert_trigger_time}", &evaluation_timestamp.to_string())
        .replace(
            "{alert_trigger_time_millis}",
            &evaluation_timestamp_millis.to_string(),
        )
        .replace(
            "{alert_trigger_time_seconds}",
            &evaluation_timestamp_seconds.to_string(),
        )
        .replace(
            "{alert_trigger_time_str}",
            &esc(&ctx.alert_trigger_time_str),
        )
        // Back-compat alias: shipped prebuilt bodies historically used {alert_time},
        // which was never substituted. Alias it to the trigger-time string.
        .replace("{alert_time}", &esc(&ctx.alert_trigger_time_str))
        .replace("{alert_description}", &esc(&ctx.alert_description));

    if let (Some(operator), Some(value)) = (&ctx.promql_operator, &ctx.promql_value) {
        resp = resp
            .replace("{alert_promql_operator}", operator)
            .replace("{alert_promql_value}", value);
    }

    // Check if {rows}, {rows:N}, {...rows}, or {...rows:N} is in a JSON context
    let is_json_rows_context = check_json_context(&resp, "rows");

    if is_json_rows_context {
        // Check if all row_tpl_val elements are actual JSON values (not string fallbacks)
        let all_json = rows_tpl_val.iter().all(|v| !v.is_string());

        if all_json {
            // Handle "{rows}" and "{rows:N}" — standard (non-spread) replacement
            if resp.contains("\"{rows}\"") || extract_rows_limit(&resp).is_some() {
                let row_limit = extract_rows_limit(&resp);
                let limited_rows = if let Some(n) = row_limit {
                    &rows_tpl_val[..n.min(rows_tpl_val.len())]
                } else {
                    rows_tpl_val
                };

                let json_array = Value::Array(limited_rows.to_vec());
                let json_str =
                    serde_json::to_string(&json_array).unwrap_or_else(|_| "[]".to_string());

                if let Some(n) = row_limit {
                    let pattern = format!("\"{{rows:{n}}}\"");
                    resp = resp.replace(&pattern, &json_str);
                    // Also replace plain "{rows}" if it coexists
                    if resp.contains("\"{rows}\"") {
                        let all_rows_str =
                            serde_json::to_string(&Value::Array(rows_tpl_val.to_vec()))
                                .unwrap_or_else(|_| "[]".to_string());
                        resp = resp.replace("\"{rows}\"", &all_rows_str);
                    }
                } else {
                    resp = resp.replace("\"{rows}\"", &json_str);
                }
            }

            // Handle "{...rows}" and "{...rows:N}" — spread/flatten replacement
            if has_spread_rows(&resp) {
                let spread_limit = extract_spread_rows_limit(&resp);
                let spread_rows = if let Some(n) = spread_limit {
                    &rows_tpl_val[..n.min(rows_tpl_val.len())]
                } else {
                    rows_tpl_val
                };

                // Flatten: if a row value is an array, spread its elements; otherwise include as-is
                let flattened: Vec<Value> = spread_rows
                    .iter()
                    .flat_map(|v| match v {
                        Value::Array(arr) => arr.clone(),
                        other => vec![other.clone()],
                    })
                    .collect();

                let json_str = serde_json::to_string(&Value::Array(flattened))
                    .unwrap_or_else(|_| "[]".to_string());

                if let Some(n) = spread_limit {
                    let pattern = format!("\"{{...rows:{n}}}\"");
                    resp = resp.replace(&pattern, &json_str);
                    // Also replace plain "{...rows}" if it coexists
                    if resp.contains("\"{...rows}\"") {
                        let all_flattened: Vec<Value> = rows_tpl_val
                            .iter()
                            .flat_map(|v| match v {
                                Value::Array(arr) => arr.clone(),
                                other => vec![other.clone()],
                            })
                            .collect();
                        let all_str = serde_json::to_string(&Value::Array(all_flattened))
                            .unwrap_or_else(|_| "[]".to_string());
                        resp = resp.replace("\"{...rows}\"", &all_str);
                    }
                } else {
                    resp = resp.replace("\"{...rows}\"", &json_str);
                }
            }
        } else {
            // Fallback to string behavior for non-JSON row values
            process_variable_replace(
                &mut resp,
                "rows",
                &VarValue::JsonArray(rows_tpl_val),
                is_email,
            );
        }
    } else {
        // Normal string replacement (non-JSON context)
        process_variable_replace(
            &mut resp,
            "rows",
            &VarValue::JsonArray(rows_tpl_val),
            is_email,
        );
    }

    for (key, values) in ctx.row_columns.iter() {
        // Match both bare `{key}` and length-suffixed `{key:N}` forms.
        if resp.contains(&format!("{{{key}}}")) || resp.contains(&format!("{{{key}:")) {
            process_variable_replace(&mut resp, key, &VarValue::Str(&values.join(", ")), is_email);
        }
    }
    for (key, value) in ctx.context_attributes.iter() {
        if is_email && ctx.render_hints.escape_email_attributes {
            let escaped = html_escape(value);
            process_variable_replace(&mut resp, key, &VarValue::Str(&escaped), is_email);
        } else if escape {
            // Another kind's JSON body: real JSON string escaping, as for its scalars.
            scan_and_replace_var(&mut resp, key, |len| {
                json_string_contents(&VarValue::Str(value).to_string_with_length(len, true))
            });
        } else if ctx.kind != NotificationKind::Alert && !is_email {
            // Another kind's plain text body, such as an SNS message, gets its attributes as
            // written.
            scan_and_replace_var(&mut resp, key, |len| {
                VarValue::Str(value).to_string_with_length(len, true)
            });
        } else {
            process_variable_replace(&mut resp, key, &VarValue::Str(value), is_email);
        }
    }

    // Substitute endpoint metadata variables (e.g., credential_assignmentGroup,
    // credential_priority)
    for (key, value) in ctx.metadata.iter() {
        resp = resp.replace(&format!("{{{}}}", key), value);
    }

    // ── Group variables, LAST (M-4) ─────────────────────────────────────────
    // Position is the whole defence, not a detail. Label values are user data
    // and can contain `{...}`; because nothing runs after this, a pod named
    // `{alert_name}` is written literally instead of being expanded into the
    // alert's name by a later pass. Anything added below this point reopens
    // that hole.
    //
    // The `group.` prefix is the other half: it stops a label called
    // `alert_name` from shadowing the alert's own variable.
    if let Some(labels) = &ctx.group_labels {
        for (name, value) in config::meta::alerts::grouping::group_template_vars(labels) {
            process_variable_replace(&mut resp, &name, &VarValue::Str(&value), is_email);
        }
    }

    resp
}

/// Stringify one row value exactly the way `get_row_column_map` always has.
pub(crate) fn stringify_row_value(value: &Value) -> String {
    if value.is_string() {
        value.as_str().unwrap_or_default().to_string()
    } else if value.is_f64() {
        value.as_f64().unwrap_or_default().to_string()
    } else {
        value.to_string()
    }
}

/// Checks if a variable is being used in a JSON context (i.e., as a direct value in JSON)
/// For example, {"key": "{var}"} returns true, but {"key": "text {var} text"} returns false.
/// Also detects "{var:N}" patterns (e.g., "{rows:3}") and spread patterns
/// "{...var}" / "{...var:N}".
pub(crate) fn check_json_context(tpl: &str, var_name: &str) -> bool {
    // Check for "{var}" pattern
    let pattern_with_quotes = format!("\"{{{var_name}}}\"");
    if is_json_value_position(tpl, &pattern_with_quotes) {
        return true;
    }

    // Check for "{var:N}" pattern (e.g., "{rows:3}")
    if check_json_context_with_prefix(tpl, &format!("\"{{{var_name}:")) {
        return true;
    }

    // Check for "{...var}" spread pattern
    let spread_pattern = format!("\"{{...{var_name}}}\"");
    if is_json_value_position(tpl, &spread_pattern) {
        return true;
    }

    // Check for "{...var:N}" spread pattern (e.g., "{...rows:3}")
    if check_json_context_with_prefix(tpl, &format!("\"{{...{var_name}:")) {
        return true;
    }

    false
}

/// Helper to check if a "{var:N}" or "{...var:N}" style pattern is in JSON value position.
pub(crate) fn check_json_context_with_prefix(tpl: &str, prefix: &str) -> bool {
    if let Some(start) = tpl.find(prefix) {
        let after_prefix = start + prefix.len();
        if let Some(end) = tpl[after_prefix..].find("}\"") {
            let num_str = &tpl[after_prefix..after_prefix + end];
            if num_str.parse::<usize>().is_ok() {
                let full_pattern = &tpl[start..after_prefix + end + 2]; // includes closing }"
                if is_json_value_position(tpl, full_pattern) {
                    return true;
                }
            }
        }
    }
    false
}

/// Checks if a pattern appears in a JSON value position (after `:` and before `,` or `}`)
pub(crate) fn is_json_value_position(tpl: &str, pattern: &str) -> bool {
    if let Some(pos) = tpl.find(pattern) {
        let before = &tpl[..pos];
        let after = &tpl[pos + pattern.len()..];

        let before_trimmed = before.trim_end();
        let after_trimmed = after.trim_start();

        if before_trimmed.ends_with(':')
            && (after_trimmed.starts_with(',') || after_trimmed.starts_with('}'))
        {
            return true;
        }
    }
    false
}

/// Extracts the row limit N from a "{rows:N}" pattern in the template string.
/// Returns None if only "{rows}" is present (no limit).
pub(crate) fn extract_rows_limit(tpl: &str) -> Option<usize> {
    extract_limit_with_prefix(tpl, "\"{rows:")
}

/// Extracts the row limit N from a "{...rows:N}" spread pattern in the template string.
/// Returns None if only "{...rows}" is present (no limit).
pub(crate) fn extract_spread_rows_limit(tpl: &str) -> Option<usize> {
    extract_limit_with_prefix(tpl, "\"{...rows:")
}

/// Returns true if the template contains a spread rows pattern ("{...rows}" or "{...rows:N}").
pub(crate) fn has_spread_rows(tpl: &str) -> bool {
    tpl.contains("\"{...rows}\"") || extract_spread_rows_limit(tpl).is_some()
}

pub(crate) fn extract_limit_with_prefix(tpl: &str, prefix: &str) -> Option<usize> {
    if let Some(start) = tpl.find(prefix) {
        let after_prefix = start + prefix.len();
        if let Some(end) = tpl[after_prefix..].find("}\"") {
            let num_str = &tpl[after_prefix..after_prefix + end];
            return num_str.parse::<usize>().ok();
        }
    }
    None
}

pub(crate) fn process_variable_replace(
    tpl: &mut String,
    var_name: &str,
    var_val: &VarValue,
    is_email: bool,
) {
    scan_and_replace_var(tpl, var_name, |len| {
        var_val.to_string_with_length(len, is_email)
    });
}

/// Shared `{var}` / `{var:N}` scanner.
///
/// Used by both the custom-kind path ([`process_variable_replace`], which
/// bakes JSON-escaping into `render`) and the content-kind path
/// (`super::resolve::substitute_raw`, which passes through raw values with NO
/// escaping — escaping there happens later, per-format, in the renderers).
/// `render(len)` receives the requested truncation length (`0` = no
/// truncation, i.e. the bare `{var}` form) and returns the final replacement
/// string; it decides escaping, truncation, and formatting.
pub(crate) fn scan_and_replace_var(
    tpl: &mut String,
    var_name: &str,
    mut render: impl FnMut(usize) -> String,
) {
    // 1) Handle every `{var:N}` occurrence first. We scan left-to-right and advance `cursor` past
    //    each match so we don't loop forever on inputs that can't be parsed (e.g. `{var:abc}`) and
    //    so multiple distinct lengths in the same template (`{msg:100}` and `{msg:200}`) are all
    //    replaced.
    let prefix = format!("{{{var_name}:");
    let mut cursor = 0usize;
    while let Some(rel_start) = tpl[cursor..].find(&prefix) {
        let start = cursor + rel_start;
        let num_start = start + prefix.len();
        let Some(end_offset) = tpl[num_start..].find('}') else {
            break;
        };
        let num_end = num_start + end_offset;
        let full_end = num_end + 1; // include the closing `}`
        let len = tpl[num_start..num_end].parse::<usize>().unwrap_or_default();
        if len > 0 {
            let replacement = render(len);
            tpl.replace_range(start..full_end, &replacement);
            cursor = start + replacement.len();
        } else {
            // Invalid/zero length — skip past this occurrence to avoid an
            // infinite loop, but leave the original substring untouched.
            cursor = full_end;
        }
    }

    // 2) Then handle every bare `{var}` occurrence.
    let bare = format!("{{{var_name}}}");
    if tpl.contains(&bare) {
        *tpl = tpl.replace(&bare, &render(0));
    }
}

pub(crate) fn format_variable_value(val: String) -> String {
    val.chars()
        .map(|c| match c {
            '\'' => "\\\\'".to_string(),
            '"' => "\\\"".to_string(),
            '\\' => "\\\\".to_string(),
            '\n' => "\\n".to_string(),
            '\r' => "\\r".to_string(),
            '\t' => "\\t".to_string(),
            '\0' => "\\u{0}".to_string(),
            '\x1b' => "\\u{1b}".to_string(),
            '\x08' => "\\u{8}".to_string(),
            '\x0c' => "\\u{c}".to_string(),
            '\x0b' => "\\u{b}".to_string(),
            '\x01' => "\\u{1}".to_string(),
            '\x02' => "\\u{2}".to_string(),
            '\x1f' => "\\u{1f}".to_string(),
            _ => c.to_string(),
        })
        .collect::<String>()
}

pub(crate) enum VarValue<'a> {
    Str(&'a str),
    JsonArray(&'a [Value]),
}

impl VarValue<'_> {
    pub(crate) fn len(&self) -> usize {
        match self {
            VarValue::Str(v) => v.chars().count(),
            VarValue::JsonArray(v) => v.len(),
        }
    }

    pub(crate) fn to_string_with_length(&self, n: usize, is_email: bool) -> String {
        let n = if n > 0 && n < self.len() {
            n
        } else {
            self.len()
        };
        match self {
            VarValue::Str(v) => {
                let s = v.chars().take(n).collect::<String>();
                if is_email {
                    s
                } else {
                    format_variable_value(s)
                }
            }
            VarValue::JsonArray(v) => {
                // Convert JSON values to strings
                let strings: Vec<String> = v[0..n]
                    .iter()
                    .map(|val| {
                        let s = if val.is_string() {
                            val.as_str().unwrap_or("").to_string()
                        } else {
                            val.to_string()
                        };
                        if is_email {
                            s
                        } else {
                            format_variable_value(s)
                        }
                    })
                    .collect();
                strings.join(if is_email { "" } else { "\\n" })
            }
        }
    }
}

/// format_variable_value leaves some control characters raw, which breaks a JSON body.
fn json_string_contents(value: &str) -> String {
    let quoted = serde_json::to_string(value).unwrap_or_default();
    quoted
        .strip_prefix('"')
        .and_then(|q| q.strip_suffix('"'))
        .unwrap_or_default()
        .to_string()
}

fn html_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

#[cfg(test)]
mod golden {
    //! Byte-identity corpus for the custom-kind renderer.
    //!
    //! These constants were captured from the CURRENT (pre-refactor) output and
    //! frozen. They are the contract every existing customer's notification
    //! already depends on. NEVER edit a GOLDEN_* to make a change pass — if a
    //! golden breaks, the change broke rendering.

    use config::meta::alerts::level::AlertLevel;

    use super::*;

    #[test]
    fn another_kinds_quoted_name_keeps_a_custom_json_body_valid() {
        let ctx = NotificationContext {
            kind: NotificationKind::Downtime,
            alert_name: "Nightly \"deploy\" <db>".into(),
            alert_description: "line one\nline two".into(),
            ..Default::default()
        };
        let body = apply_custom_template(
            r#"{"text":"{alert_name}","detail":"{alert_description}"}"#,
            &ctx,
            false,
        );
        let json: serde_json::Value = serde_json::from_str(&body).expect(&body);
        assert_eq!(json["text"], "Nightly \"deploy\" <db>");
        assert_eq!(json["detail"], "line one\nline two");
        let ctl = NotificationContext {
            alert_name: "esc \u{1b}[31m red".into(),
            alert_description: "col\tcol \u{1} \u{7f}".into(),
            ..ctx.clone()
        };
        let body = apply_custom_template(
            r#"{"text":"{alert_name}","detail":"{alert_description}"}"#,
            &ctl,
            false,
        );
        let json: serde_json::Value = serde_json::from_str(&body).expect(&body);
        assert_eq!(json["text"], "esc \u{1b}[31m red");
        assert_eq!(json["detail"], "col\tcol \u{1} \u{7f}");
        let attrs = NotificationContext {
            context_attributes: vec![("check_error".into(), "timed \"out\"\n\u{1b}x".into())],
            ..ctx.clone()
        };
        let body = apply_custom_template(r#"{"error":"{check_error}"}"#, &attrs, false);
        let json: serde_json::Value = serde_json::from_str(&body).expect(&body);
        assert_eq!(json["error"], "timed \"out\"\n\u{1b}x");
        assert_eq!(
            apply_custom_template("[prod] {alert_name}", &ctx, false),
            "[prod] Nightly \"deploy\" <db>"
        );
        assert!(looks_like_json("[true, \"{alert_name}\"]"));
        assert!(looks_like_json("[ null ]"));
        assert!(!looks_like_json("[test] {alert_name}"));
        let sns = NotificationContext {
            context_attributes: vec![("check_error".into(), "timed \"out\"\nnow".into())],
            ..ctx.clone()
        };
        assert_eq!(
            apply_custom_template("error: {check_error}", &sns, false),
            "error: timed \"out\"\nnow"
        );
        // A plain text body, such as an SNS message, gets the values as written.
        assert_eq!(
            apply_custom_template("{alert_name}: {alert_description}", &ctx, false),
            "Nightly \"deploy\" <db>: line one\nline two"
        );
        // An alert keeps the raw insert it always had.
        let alert = NotificationContext {
            alert_name: "cpu high".into(),
            ..Default::default()
        };
        assert_eq!(
            apply_custom_template(r#"{"text":"{alert_name}"}"#, &alert, false),
            r#"{"text":"cpu high"}"#
        );
    }

    #[test]
    fn a_shipped_prebuilt_body_escapes_alert_values_and_an_edited_one_does_not() {
        let ctx = NotificationContext {
            alert_name: "cpu \"high\"\nnow".into(),
            alert_description: r#"{"cpu":99}"#.into(),
            ..Default::default()
        };
        for kind in [
            "slack",
            "msteams",
            "discord",
            "webhook",
            "opsgenie",
            "pagerduty",
        ] {
            let template = config::prebuilt_loader::get_prebuilt_template(kind).unwrap();
            let body = apply_template_body(&template, &ctx, false);
            let json: serde_json::Value =
                serde_json::from_str(&body).unwrap_or_else(|e| panic!("{kind}: {e}: {body}"));
            assert!(
                json.to_string().contains(r#"cpu \"high\"\nnow"#),
                "{kind}: {body}"
            );
        }
        let mut edited = config::prebuilt_loader::get_prebuilt_template("webhook").unwrap();
        edited.body = r#"{"data": {alert_description}}"#.into();
        assert_eq!(
            apply_template_body(&edited, &ctx, false),
            r#"{"data": {"cpu":99}}"#
        );
    }

    #[test]
    fn a_synthetics_email_body_html_escapes_the_scalars() {
        let mut ctx = NotificationContext {
            kind: NotificationKind::Synthetics,
            alert_name: "API <prod>".into(),
            ..Default::default()
        };
        ctx.render_hints.escape_email_attributes = true;
        assert_eq!(
            apply_custom_template("<h2>{alert_name}</h2>", &ctx, true),
            "<h2>API &lt;prod&gt;</h2>"
        );
        // Without the hint, as for every alert, the insert stays raw.
        ctx.render_hints.escape_email_attributes = false;
        assert_eq!(
            apply_custom_template("<h2>{alert_name}</h2>", &ctx, true),
            "<h2>API <prod></h2>"
        );
    }

    #[test]
    fn an_escaped_email_gives_a_modifier_the_raw_value() {
        let mut ctx = NotificationContext {
            kind: NotificationKind::Synthetics,
            alert_name: "R&D <prod>".into(),
            context_attributes: vec![("check_status".into(), "a&b".into())],
            ..Default::default()
        };
        ctx.render_hints.escape_email_attributes = true;
        let tpl = r#"<p>{alert_name|map("R&D <prod>"=team)} {check_status|map("a&b"=hit)} {alert_name}</p>"#;
        assert_eq!(
            apply_custom_template(tpl, &ctx, true),
            "<p>team hit R&amp;D &lt;prod&gt;</p>"
        );
    }

    fn fixture_ctx() -> NotificationContext {
        NotificationContext {
            org_name: "default".into(),
            stream_type: "logs".into(),
            stream_name: "app".into(),
            alert_name: "CPU \"high\"".into(), // hostile: quote must JSON-escape
            alert_type: "scheduled".into(),
            alert_period: "10".into(),
            alert_operator: ">=".into(),
            alert_threshold: "80".into(),
            alert_count: "3".into(),
            alert_agg_value: "92.5".into(),
            alert_level: "critical".into(),
            alert_status: "firing".to_string(),
            episode_id: None,
            recovery_reason: String::new(),
            alert_priority: "P1".into(),
            alert_tags: "infra, prod".into(),
            alert_threshold_crit: "90".into(),
            alert_threshold_warn: "80".into(),
            alert_threshold_operator: ">".into(),
            alert_start_time: "2026-08-01T10:00:00".into(),
            alert_end_time: "2026-08-01T10:10:00".into(),
            alert_start_time_millis: "1785578400000".into(),
            alert_end_time_millis: "1785579000000".into(),
            alert_url: "https://o2.example/short/abc".into(),
            alert_trigger_time: 1_754_000_000_000_000,
            alert_trigger_time_str: "2026-08-01T10:10:00".into(),
            alert_description: "cpu > 80\nfor 10m".into(), // hostile: newline
            promql_operator: None,
            promql_value: None,
            rows: vec![
                serde_json::from_str(r#"{"host":"web-1","cpu":92.5}"#).unwrap(),
                serde_json::from_str(r#"{"host":"web-2","cpu":88.1}"#).unwrap(),
            ],
            rows_tpl_val: vec![
                serde_json::json!("web-1 92.5"),
                serde_json::json!("web-2 88.1"),
            ],
            // NOTE: hand-ordered, and deliberately NOT what `build_row_columns`
            // would emit for the `rows` above. serde_json's Map is a BTreeMap,
            // so the real builder yields `cpu` before `host`. Nothing in the
            // corpus depends on cross-KEY order — only on the order of VALUES
            // within a key (`web-1, web-2`), which this fixture does match.
            // If you add a golden that depends on key order, build this from
            // `build_row_columns` instead of hand-writing it. The
            // builder→renderer seam is covered by
            // `build_row_columns_feeds_renderer_in_encounter_order` below.
            row_columns: vec![
                ("host".into(), vec!["web-1".into(), "web-2".into()]),
                ("cpu".into(), vec!["92.5".into(), "88.1".into()]),
            ],
            context_attributes: vec![("env".into(), "prod".into())],
            metadata: vec![("channel".into(), "#alerts".into())],
            group_labels: Some([("pod".into(), "{alert_name}".into())].into()),
            level: Some(AlertLevel::Critical),
            chart_url: None,
            chart_png: None,
            alert_id: String::new(),
            incident_id: String::new(),
            ..Default::default()
        }
    }

    // `{alert_*}` scalars go through the plain `.replace` chain, which does NOT
    // escape. The hostile quote in `alert_name` therefore lands RAW, producing
    // invalid JSON. Pre-existing behavior, frozen deliberately, reported as a
    // finding — see `golden_escaping_applies_to_process_variable_replace_path`
    // for the path where escaping IS applied.
    const GOLDEN_SCALARS: &str = r#"{"text":"CPU "high" >= 80 on app"}"#;
    // `{alert_description:8}` is NOT substituted: the `{var:N}` length form is
    // implemented only in `process_variable_replace`, and scalars never reach
    // it. The literal template text survives. Pre-existing; reported.
    const GOLDEN_TRUNC: &str = r#"{"d":"{alert_description:8}"}"#;
    // `rows_tpl_val` holds JSON *strings*, so `all_json` is false and the JSON
    // fast path is skipped in favour of the string join ("\\n", non-email).
    const GOLDEN_ROWS_JSON: &str = r#"{"rows": "web-1 92.5\nweb-2 88.1"}"#;
    // `{...rows:1}` with string row values is a no-op: `check_json_context`
    // says "JSON context", `all_json` is false, and the string fallback only
    // knows `{rows}` / `{rows:N}` — never the spread spelling. Pre-existing
    // leak of raw template text; reported.
    const GOLDEN_SPREAD: &str = r#"{"rows": "{...rows:1}"}"#;
    // is_email = true → multi-value join is "".
    const GOLDEN_EMAIL: &str = "rows: web-1 92.5web-2 88.1";
    // is_email = false → multi-value join is "\\n" (a literal backslash-n).
    const GOLDEN_EMAIL_FALSE: &str = r"rows: web-1 92.5\nweb-2 88.1";
    // Group labels substitute LAST, so the pod value "{alert_name}" lands
    // literally instead of expanding to `CPU "high"`. Injection guard holds.
    const GOLDEN_GROUP: &str = r#"{"pod":"{alert_name}"}"#;
    const GOLDEN_META: &str = r##"{"ch":"#alerts","env":"prod"}"##;
    // Deterministic encounter-order join, pinned by `build_row_columns`.
    const GOLDEN_HOSTS: &str = r#"{"hosts":"web-1, web-2"}"#;
    // Escaping IS applied on the process_variable_replace path: web"1 → web\"1.
    const GOLDEN_ESCAPE: &str = r#"{"hosts":"web\"1"}"#;
    // Truncation is pre-escape: raw web"1 → 4 chars web" → escaped web\".
    const GOLDEN_TRUNC_ROW: &str = r#"{"h":"web\""}"#;

    #[test]
    fn recovery_reason_renders_on_a_recovery_and_is_empty_on_a_firing() {
        let tpl = "{alert_status}:{recovery_reason}:{group.host}";
        let mut ctx = fixture_ctx();
        ctx.group_labels = Some(std::collections::BTreeMap::from([(
            "host".to_string(),
            "a".to_string(),
        )]));
        assert_eq!(apply_custom_template(tpl, &ctx, false), "firing::a");
        ctx.alert_status = "resolved".into();
        ctx.recovery_reason = "disappeared".into();
        assert_eq!(
            apply_custom_template(tpl, &ctx, false),
            "resolved:disappeared:a"
        );
    }

    #[test]
    fn a_partial_firing_names_its_missing_sites() {
        let tpl = "{missing_sites}|{alert_description}";
        let ctx = fixture_ctx();
        let description = ctx.alert_description.clone();
        assert_eq!(
            apply_custom_template(tpl, &ctx, false),
            format!("|{description}")
        );
        let sites = ["r2/scb".to_string(), "r3/scc".to_string()];
        let partial = ctx.clone().with_missing_sites(&sites);
        let note = "sites r2/scb, r3/scc are not reporting; results exclude their data";
        assert_eq!(
            apply_custom_template(tpl, &partial, false),
            format!("r2/scb, r3/scc|{description} ({note})")
        );
        // A body that shows neither variable gets the line, even when it names the sites; a JSON
        // object gets the real list in its field.
        let mut template = config::prebuilt_loader::get_prebuilt_template("webhook").unwrap();
        for (body, is_email, sent) in [
            (
                "{alert_name} fired",
                false,
                format!("CPU \"high\" fired\n{note}"),
            ),
            (
                "<html><BODY>x</BODY></html>",
                true,
                format!("<html><BODY>x<p>{note}</p></BODY></html>"),
            ),
            (
                "{missing_sites} left out",
                false,
                "r2/scb, r3/scc left out".into(),
            ),
            (
                "r2/scb, r3/scc fired",
                false,
                format!("r2/scb, r3/scc fired\n{note}"),
            ),
            (
                "{\"text\": \"cpu\"\n}",
                false,
                r#"{"text":"cpu","missing_sites":["r2/scb","r3/scc"]}"#.into(),
            ),
            (
                r#"{"missing_sites": []}"#,
                false,
                r#"{"missing_sites":["r2/scb","r3/scc"]}"#.into(),
            ),
            (r#"["cpu"]"#, false, r#"["cpu"]"#.into()),
        ] {
            template.body = body.into();
            assert_eq!(
                apply_template_body(&template, &partial, is_email),
                sent,
                "{body}"
            );
        }
        template.body = "{alert_name} fired".into();
        assert_eq!(
            apply_template_body(&template, &ctx, false),
            "CPU \"high\" fired"
        );
    }

    #[test]
    fn golden_scalars() {
        let out = apply_custom_template(
            r#"{"text":"{alert_name} {alert_operator} {alert_threshold} on {stream_name}"}"#,
            &fixture_ctx(),
            false,
        );
        assert_eq!(out, GOLDEN_SCALARS);
    }

    #[test]
    fn golden_var_truncation() {
        let out = apply_custom_template(r#"{"d":"{alert_description:8}"}"#, &fixture_ctx(), false);
        assert_eq!(out, GOLDEN_TRUNC);
    }

    /// Diagnostic companion to `golden_var_truncation`: `{var:N}` truncation is
    /// implemented in `process_variable_replace`, so it works for row
    /// columns / context attributes / group labels but NOT for the `{alert_*}`
    /// scalars, which are plain `.replace`. Truncation happens PRE-escape on
    /// the raw value: "web\"1" truncated to 4 chars is `web"` → `web\"`.
    #[test]
    fn golden_truncation_applies_to_process_variable_replace_path() {
        let mut ctx = fixture_ctx();
        ctx.row_columns = vec![("host".into(), vec!["web\"1".into()])];
        let out = apply_custom_template(r#"{"h":"{host:4}"}"#, &ctx, false);
        assert_eq!(out, GOLDEN_TRUNC_ROW);
    }

    #[test]
    fn golden_rows_json_context() {
        let out = apply_custom_template(r#"{"rows": "{rows}"}"#, &fixture_ctx(), false);
        assert_eq!(out, GOLDEN_ROWS_JSON);
    }

    /// The `_millis` variants substitute alongside the formatted times, which keep their output.
    #[test]
    fn start_and_end_time_millis_substitute() {
        let out = apply_custom_template(
            r#"{"from":"{alert_start_time_millis}","to":"{alert_end_time_millis}","at":"{alert_start_time}"}"#,
            &fixture_ctx(),
            false,
        );
        assert_eq!(
            out,
            r#"{"from":"1785578400000","to":"1785579000000","at":"2026-08-01T10:00:00"}"#
        );
    }

    #[test]
    fn golden_spread_rows_limit() {
        let out = apply_custom_template(r#"{"rows": "{...rows:1}"}"#, &fixture_ctx(), false);
        assert_eq!(out, GOLDEN_SPREAD);
    }

    #[test]
    fn golden_email_newlines() {
        let out = apply_custom_template("rows: {rows}", &fixture_ctx(), true);
        assert_eq!(out, GOLDEN_EMAIL);
    }

    #[test]
    fn golden_non_email_newlines() {
        // Same template, is_email = false → multi-value join is "\\n", not "".
        let out = apply_custom_template("rows: {rows}", &fixture_ctx(), false);
        assert_eq!(out, GOLDEN_EMAIL_FALSE);
    }

    #[test]
    fn golden_group_labels_last_injection_safe() {
        // pod value "{alert_name}" must land literally — group labels substitute LAST.
        let out = apply_custom_template(r#"{"pod":"{group.pod}"}"#, &fixture_ctx(), false);
        assert_eq!(out, GOLDEN_GROUP);
    }

    #[test]
    fn golden_metadata_and_context_attributes() {
        let out =
            apply_custom_template(r#"{"ch":"{channel}","env":"{env}"}"#, &fixture_ctx(), false);
        assert_eq!(out, GOLDEN_META);
    }

    /// Diagnostic companion to `golden_scalars`: proves JSON escaping is alive
    /// and works — it is applied by `process_variable_replace`, which handles
    /// row columns / context attributes / group labels, NOT by the leading
    /// `.replace` chain that handles the `{alert_*}` scalars. A quote in a ROW
    /// value escapes; a quote in `{alert_name}` does not. See the report.
    #[test]
    fn golden_escaping_applies_to_process_variable_replace_path() {
        let mut ctx = fixture_ctx();
        ctx.row_columns = vec![("host".into(), vec!["web\"1".into()])];
        let out = apply_custom_template(r#"{"hosts":"{host}"}"#, &ctx, false);
        assert_eq!(out, GOLDEN_ESCAPE);
    }

    /// Email templates do not JSON-escape values: a raw quote lands literally.
    #[test]
    fn golden_email_escaping_not_applied_to_process_variable_replace_path() {
        let mut ctx = fixture_ctx();
        ctx.row_columns = vec![("host".into(), vec!["web\"1".into()])];
        let out = apply_custom_template(r#"{"hosts":"{host}"}"#, &ctx, true);
        assert_eq!(out, r#"{"hosts":"web"1"}"#);
    }

    /// The builder→renderer seam, end to end.
    ///
    /// Every other golden hand-writes `row_columns`, so none of them actually
    /// exercises `build_row_columns` — the function whose whole purpose is the
    /// determinism pin. This one starts from a real `&[Map<String, Value>]`,
    /// runs it through the builder, and renders the result, so the
    /// HashMap→Vec ordering change is verified where it ships rather than only
    /// in isolation.
    #[test]
    fn build_row_columns_feeds_renderer_in_encounter_order() {
        let base = fixture_ctx();
        let mut ctx = base.clone();
        // Derive row_columns from the fixture's real rows instead of the
        // hand-written list.
        ctx.row_columns = super::super::context::build_row_columns(&base.rows);

        let out = apply_custom_template(r#"{"hosts":"{host}"}"#, &ctx, false);
        assert_eq!(out, GOLDEN_HOSTS);

        // Numeric column travels the same seam and keeps encounter order too.
        let out_cpu = apply_custom_template(r#"{"cpu":"{cpu}"}"#, &ctx, false);
        assert_eq!(out_cpu, r#"{"cpu":"92.5, 88.1"}"#);
    }

    #[test]
    fn golden_multirow_scalar_join() {
        // Single-column, two distinct values → deterministic encounter-order join.
        let out = apply_custom_template(r#"{"hosts":"{host}"}"#, &fixture_ctx(), false);
        assert_eq!(out, GOLDEN_HOSTS);
    }

    #[test]
    fn custom_numeric_modifiers_and_precedence() {
        let mut ctx = fixture_ctx();
        ctx.alert_agg_value = "0.9123".into();
        ctx.row_columns = vec![
            ("bytes".into(), vec!["1048576".into()]),
            ("rate".into(), vec!["1234567".into()]),
            ("latency".into(), vec!["3661.9".into()]),
            ("alert_agg_value".into(), vec!["0.5".into()]),
            ("multi".into(), vec!["1".into(), "2".into()]),
            ("literal|humanize".into(), vec!["raw".into()]),
        ];
        ctx.context_attributes.push(("rate".into(), "10".into()));
        ctx.metadata.push(("rate".into(), "20".into()));
        assert_eq!(
            apply_custom_template(
                "{alert_agg_value|humanizePercentage} {bytes|humanize1024} {rate|humanize} {latency|humanizeDuration} {multi|humanize} {literal|humanize} {rate:2}",
                &ctx,
                false
            ),
            "91.23% 1Mi 1.235M 1h 1m 1s {multi|humanize} raw 12"
        );
    }

    #[test]
    fn custom_modifiers_leave_fallbacks_and_data_untouched() {
        let mut ctx = fixture_ctx();
        ctx.context_attributes.extend([
            ("bad".into(), "abc".into()),
            ("nan".into(), "NaN".into()),
            ("inf".into(), "+Inf".into()),
            ("negative_inf".into(), "-Inf".into()),
            ("payload".into(), "{alert_count|humanizePercentage}".into()),
        ]);
        ctx.rows_tpl_val = vec![Value::String("{alert_count|humanizePercentage}".into())];
        let tpl = "{bad|humanize} {missing|humanize} {nan|humanizeDuration} {inf|humanize1024} {negative_inf|humanizePercentage} {alert_count|unknown} {alert_count|} {payload} {rows}";
        assert_eq!(
            apply_custom_template(tpl, &ctx, true),
            "{bad|humanize} {missing|humanize} NaN +Inf -Inf% {alert_count|unknown} {alert_count|} {alert_count|humanizePercentage} {alert_count|humanizePercentage}"
        );
    }

    #[test]
    fn custom_timestamp_and_size_modifiers() {
        let mut ctx = fixture_ctx();
        ctx.row_columns = vec![
            ("bytes".into(), vec!["1536".into()]),
            ("t".into(), vec!["1700000000123456".into()]),
        ];
        ctx.context_attributes = vec![("zero".into(), "0".into())];
        assert_eq!(
            apply_custom_template(
                r#"{bytes|humanSize} {t|formatTimestampMicros} {zero|formatTimestamp("%Y-%m-%d %H:%M %:z", "Asia/Shanghai")}"#,
                &ctx,
                true
            ),
            "1.5 KiB 2023-11-14T22:13:20.123456Z 1970-01-01 08:00 +08:00"
        );
        let tpl = r#"{"date":"{zero|formatTimestamp("{host} %Y \"quoted\"", "UTC")}"}"#;
        assert_eq!(
            apply_custom_template(tpl, &ctx, false),
            r#"{"date":"{host} 1970 \"quoted\""}"#
        );
        let bad = r#"{zero|formatTimestamp("%Q")} {zero|formatTimestamp("%Y", "bad")} {bytes|humanSize()}"#;
        assert_eq!(apply_custom_template(bad, &ctx, true), bad);
    }

    #[test]
    fn custom_modifiers_use_existing_json_column_aggregation() {
        let rows = vec![serde_json::from_value(serde_json::json!({"ratio":0.9123,"bytes":"1048576","rate":1234567,"latency":"61.9"})).unwrap(), serde_json::from_value(serde_json::json!({"ratio":"0.9123","bytes":1048576,"rate":"1234567","latency":61.9})).unwrap()];
        let ctx = NotificationContext {
            row_columns: super::super::context::build_row_columns(&rows),
            ..Default::default()
        };
        assert_eq!(
            apply_custom_template(
                "{ratio|humanizePercentage} {bytes|humanize1024} {rate|humanize} {latency|humanizeDuration}",
                &ctx,
                false
            ),
            "91.23% 1Mi 1.235M 1m 1s"
        );
    }

    #[test]
    fn custom_rejects_lengths_and_preserves_literal_field_names() {
        let ctx = NotificationContext {
            alert_count: "1536".into(),
            row_columns: vec![
                ("bytes".into(), vec!["1536".into()]),
                ("metric:2".into(), vec!["1536".into()]),
                ("literal:2|humanSize".into(), vec!["literal value".into()]),
            ],
            ..Default::default()
        };
        let tpl = "{bytes:2|humanSize} {metric:2|humanSize} {literal:2|humanSize} {literal:2|humanSize:4} {bytes|humanSize} {alert_count:1|humanize}";
        assert_eq!(
            apply_custom_template(tpl, &ctx, false),
            "{bytes:2|humanSize} 1.5 KiB literal value lite 1.5 KiB {alert_count:1|humanize}"
        );
    }

    #[test]
    fn custom_rejected_modifiers_preserve_exact_source() {
        let ctx = NotificationContext {
            row_columns: vec![
                ("t".into(), vec!["0".into()]),
                ("host".into(), vec!["expanded".into()]),
                ("bad".into(), vec!["NaN".into()]),
            ],
            ..Default::default()
        };
        for tpl in [
            r#"{t|formatTimestamp("{host} %Q")}"#,
            r#"{t|formatTimestamp("{host} %Y", "invalid-zone")}"#,
            r#"{missing|formatTimestamp("{host} %Y")}"#,
            r#"{bad|formatTimestamp("{host} %Y")}"#,
            r#"{t|formatTimestamp("{host} %Y",)}"#,
            r#"{t|formatTimestamp({host})}"#,
            r#"{t|unknown("{host}")}"#,
        ] {
            for is_email in [false, true] {
                assert_eq!(apply_custom_template(tpl, &ctx, is_email), tpl);
            }
        }
        for (tpl, expected) in [
            (
                r#"{t|formatTimestamp("{host} %Q")} {host}"#,
                r#"{t|formatTimestamp("{host} %Q")} expanded"#,
            ),
            (
                r#"{t|formatTimestamp("{host} %Y)} {host} {t|formatTimestamp("%Y")}"#,
                r#"{t|formatTimestamp("expanded %Y)} expanded 1970"#,
            ),
            (
                "{t|formatTimestamp fired on {host} at {t}",
                "{t|formatTimestamp fired on expanded at 0",
            ),
        ] {
            assert_eq!(apply_custom_template(tpl, &ctx, true), expected);
        }
    }

    #[test]
    fn custom_json_pipes_and_links_preserve_placeholders() {
        let ctx = NotificationContext {
            alert_count: "3".into(),
            row_columns: vec![("bytes".into(), vec!["1536".into()])],
            ..Default::default()
        };
        for prefix in ["a|b", "<https://example.com|View>"] {
            let tpl = format!(
                r#"{{"text":"{prefix}","count":"{{alert_count}}","size":"{{bytes|humanSize}}","invalid":"{{bytes:2|humanSize}}","unknown":"{{bytes|unknown}}"}}"#
            );
            let expected = serde_json::json!({"text":prefix,"count":"3","size":"1.5 KiB","invalid":"{bytes:2|humanSize}","unknown":"{bytes|unknown}"});
            for is_email in [false, true] {
                let rendered = apply_custom_template(&tpl, &ctx, is_email);
                assert_eq!(serde_json::from_str::<Value>(&rendered).unwrap(), expected);
            }
        }
    }

    #[test]
    fn custom_nested_json_pipes_quotes_and_newlines() {
        let ctx = NotificationContext {
            row_columns: vec![
                ("ratio".into(), vec!["0.9123".into()]),
                ("host".into(), vec!["web\"1".into()]),
            ],
            ..Default::default()
        };
        let tpl = r#"{
            "text": "a|b \"quoted\"",
            "nested": { "link": "<https://example.com|View>",
                "host": "{host}", "ratio": "{ratio|humanizePercentage}",
                "fallback": "{missing|humanSize}" }
        }"#;
        let rendered = apply_custom_template(tpl, &ctx, false);
        assert_eq!(
            serde_json::from_str::<Value>(&rendered).unwrap(),
            serde_json::json!({
                "text":"a|b \"quoted\"", "nested":{"link":"<https://example.com|View>","host":"web\"1","ratio":"91.23%","fallback":"{missing|humanSize}"}
            })
        );
    }

    #[test]
    fn custom_inserted_values_are_not_rescanned_for_newer_tokens() {
        let ctx = NotificationContext {
            alert_name: "cpu-{notification_kind}".into(),
            ..Default::default()
        };
        let rendered = apply_custom_template(r#"{"text":"{alert_name}"}"#, &ctx, false);
        assert_eq!(rendered, r#"{"text":"cpu-{notification_kind}"}"#);
        let ctx = NotificationContext {
            alert_name: "cpu-{alert_url_label}".into(),
            alert_url: "https://o2/s/1".into(),
            alert_url_label: "View logs".into(),
            alert_detail_url: "https://o2/web/alerts/detail/a1".into(),
            alert_detail_label: "Open alert".into(),
            ..Default::default()
        };
        let rendered =
            apply_custom_template(r#"{"t":"{alert_name}","u":"{alert_url}"}"#, &ctx, false);
        assert_eq!(
            rendered,
            r#"{"t":"cpu-{alert_url_label}","u":"https://o2/s/1"}"#
        );
        let rendered = apply_custom_template(
            "{alert_url_label} {alert_url} {alert_detail_label} {alert_detail_url}",
            &ctx,
            false,
        );
        assert_eq!(
            rendered,
            "View logs https://o2/s/1 Open alert https://o2/web/alerts/detail/a1"
        );
    }

    #[test]
    fn chart_url_is_substituted_and_empty_without_a_chart() {
        let tpl = r#"{"text":"{alert_name}","image":"{chart_url}"}"#;
        let ctx = NotificationContext {
            alert_name: "spike".into(),
            kind: NotificationKind::Anomaly,
            chart_url: Some("https://o2/api/v2/o/alerts/charts/render?d=a&s=b".into()),
            ..Default::default()
        };
        assert_eq!(
            apply_custom_template(tpl, &ctx, false),
            r#"{"text":"spike","image":"https://o2/api/v2/o/alerts/charts/render?d=a&s=b"}"#
        );
        let none = NotificationContext {
            alert_name: "spike".into(),
            kind: NotificationKind::Anomaly,
            ..Default::default()
        };
        assert_eq!(
            apply_custom_template(tpl, &none, false),
            r#"{"text":"spike","image":""}"#
        );
    }

    #[test]
    fn chart_url_stays_literal_outside_an_anomaly_send() {
        let tpl = r#"{"text":"{alert_name}","image":"{chart_url}"}"#;
        let ctx = NotificationContext {
            alert_name: "cpu".into(),
            kind: NotificationKind::Alert,
            chart_url: Some("https://o2/api/v2/o/alerts/charts/render?d=a&s=b".into()),
            ..Default::default()
        };
        assert_eq!(
            apply_custom_template(tpl, &ctx, false),
            r#"{"text":"cpu","image":"{chart_url}"}"#,
            "a scheduled alert keeps the token as before D20"
        );
    }
}
