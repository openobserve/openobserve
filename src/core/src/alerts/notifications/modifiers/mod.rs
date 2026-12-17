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

mod duration;
mod humanize;
mod map;
mod numeric;
mod percentage;
mod size;
mod timestamp;

pub(crate) struct PreparedTemplate {
    pub(crate) template: String,
    replacements: Vec<(String, String)>,
}

impl PreparedTemplate {
    pub(crate) fn plain(template: String) -> Self {
        Self {
            template,
            replacements: Vec::new(),
        }
    }

    pub(crate) fn finish(&self, mut rendered: String) -> String {
        for (marker, output) in &self.replacements {
            rendered = rendered.replace(marker, output);
        }
        rendered
    }

    fn protect(&mut self, output: String) {
        // Opaque markers keep formatted and rejected expressions inert until substitution ends.
        let marker = format!("\u{e000}{:032x}\u{e001}", rand::random::<u128>());
        self.template.push_str(&marker);
        self.replacements.push((marker, output));
    }
}

/// Quote state inside a modifier's arguments; `json` marks the `\"` delimiter form.
#[derive(Default)]
struct ArgQuote {
    open: bool,
    json: bool,
    escaped: bool,
}

impl ArgQuote {
    fn opened(json: bool) -> Self {
        Self {
            open: true,
            json,
            escaped: false,
        }
    }

    fn feed(&mut self, ch: char) {
        if self.escaped {
            self.escaped = false;
        } else if ch == '\\' {
            self.escaped = true;
        } else if ch == '"' {
            self.open = false;
        }
    }
}

/// What a modifier made of one value.
pub(crate) enum Applied {
    Formatted(String),
    /// A well-formed `map` with no pair for the value.
    NoEntry,
    Failed,
}

pub(crate) fn prepare_modifiers(
    tpl: &str,
    mut lookup: impl FnMut(&str) -> Option<String>,
    mut literal_field_exists: impl FnMut(&str) -> bool,
    is_email: bool,
) -> PreparedTemplate {
    let mut prepared = PreparedTemplate::plain(String::with_capacity(tpl.len()));
    let mut cursor = 0;
    while let Some((start, end, json_escaped)) = next_placeholder(tpl, cursor) {
        prepared.template.push_str(&tpl[cursor..start]);
        let expression = &tpl[start + 1..end - 1];
        let literal = is_literal_placeholder(expression, &mut literal_field_exists);
        if let Some((field, function)) = expression.split_once('|').filter(|_| !literal) {
            let replacement = if !field.is_empty()
                && !tpl[..start].ends_with('{')
                && (!field.contains(':') || literal_field_exists(field))
            {
                let function = if json_escaped {
                    decode_json_layer(function)
                } else {
                    Some(function.to_string())
                };
                function.and_then(|function| {
                    lookup(field).and_then(|value| format_modifier(&value, &function))
                })
            } else {
                None
            };
            let output = match replacement {
                Some(output) if !is_email => super::custom::format_variable_value(output),
                Some(output) => output,
                None => tpl[start..end].to_string(),
            };
            prepared.protect(output);
        } else {
            prepared.template.push_str(&tpl[start..end]);
        }
        cursor = end;
    }
    prepared.template.push_str(&tpl[cursor..]);
    prepared
}

/// Runs `function` on `input`, telling a `map` miss from a failure. [pure]
pub(crate) fn apply_modifier(input: &str, function: &str) -> Applied {
    if let Some(output) = format_modifier(input, function) {
        return Applied::Formatted(output);
    }
    if function.starts_with("map") && is_well_formed(function) {
        Applied::NoEntry
    } else {
        Applied::Failed
    }
}

/// Whether `function` is valid: a `map` that parses, or a modifier that formats `0`. [pure]
pub(crate) fn is_well_formed(function: &str) -> bool {
    match function.strip_prefix("map") {
        Some(args) => map::is_well_formed(args),
        None => format_modifier("0", function).is_some(),
    }
}

fn next_placeholder(tpl: &str, mut cursor: usize) -> Option<(usize, usize, bool)> {
    loop {
        let mut start = None;
        let mut modifier = false;
        let mut quote = ArgQuote::default();
        let mut json_escaped = false;
        let mut nested = 0usize;
        let mut chars = tpl[cursor..].char_indices().peekable();
        while let Some((offset, ch)) = chars.next() {
            let index = cursor + offset;
            if quote.open {
                let decoded = match ch {
                    '\\' if quote.json => match read_json_escape(&mut chars) {
                        Some(decoded) => decoded,
                        None => break,
                    },
                    // A raw quote ends the JSON string, so the `\"` argument is unclosed.
                    '"' if quote.json => break,
                    ch => ch,
                };
                quote.feed(decoded);
                continue;
            }
            match ch {
                '{' if modifier => nested += 1,
                '{' => {
                    start = (!tpl[index + 1..].trim_start().starts_with('"')).then_some(index);
                    modifier = false;
                    json_escaped = false;
                }
                '|' if start.is_some() => modifier = true,
                '"' if modifier => quote = ArgQuote::opened(false),
                '\\' if modifier && chars.next_if(|(_, next)| *next == '"').is_some() => {
                    quote = ArgQuote::opened(true);
                    json_escaped = true;
                }
                '}' if nested > 0 => nested -= 1,
                '}' => {
                    if let Some(start) = start {
                        return Some((start, index + 1, json_escaped));
                    }
                }
                _ => {}
            }
        }
        // An unclosed modifier is literal text, so later placeholders still substitute.
        cursor = start.filter(|_| modifier)? + 1;
    }
}

/// Decodes the JSON escape after a backslash, so the `\"` form scans what the formatter will read.
fn read_json_escape(chars: &mut impl Iterator<Item = (usize, char)>) -> Option<char> {
    let (_, escaped) = chars.next()?;
    Some(match escaped {
        'u' => {
            let hex: String = chars.take(4).map(|(_, c)| c).collect();
            let code = (hex.len() == 4).then(|| u32::from_str_radix(&hex, 16).ok())??;
            // A lone surrogate half is neither a quote nor a backslash, so it cannot end the scan.
            char::from_u32(code).unwrap_or(char::REPLACEMENT_CHARACTER)
        }
        'n' => '\n',
        't' => '\t',
        'r' => '\r',
        other => other,
    })
}

/// Removes the one JSON escape layer a Raw payload body puts on `\"`-quoted arguments.
fn decode_json_layer(function: &str) -> Option<String> {
    serde_json::from_str(&format!("\"{function}\"")).ok()
}

fn is_literal_placeholder(
    expression: &str,
    literal_field_exists: &mut impl FnMut(&str) -> bool,
) -> bool {
    literal_field_exists(expression)
        || expression.rsplit_once(':').is_some_and(|(field, length)| {
            length.parse::<usize>().is_ok_and(|length| length > 0) && literal_field_exists(field)
        })
}

fn format_modifier(input: &str, function: &str) -> Option<String> {
    if let Some(args) = function.strip_prefix("formatTimestampMicros") {
        return timestamp::format(input, args, true);
    }
    if let Some(args) = function.strip_prefix("formatTimestamp") {
        return timestamp::format(input, args, false);
    }
    if let Some(args) = function.strip_prefix("map") {
        return map::format(input, args);
    }
    match function {
        "humanize" => humanize::format(input, false),
        "humanize1024" => humanize::format(input, true),
        "humanizeDuration" => duration::format(input),
        "humanizePercentage" => percentage::format(input),
        "humanSize" => size::format(input),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn render_modifiers(tpl: &str, lookup: impl FnMut(&str) -> Option<String>) -> String {
        let lookup = std::cell::RefCell::new(lookup);
        let prepared = prepare_modifiers(
            tpl,
            |field| lookup.borrow_mut()(field),
            |field| lookup.borrow_mut()(field).is_some(),
            true,
        );
        prepared.finish(prepared.template.clone())
    }

    #[test]
    fn parser_preserves_unsupported_and_literal_fields() {
        let tpl = "{v} {v|unknown} {missing|humanize} {v|} {|humanize} {v|humanize|humanize} {v|humanize:2} {{v|humanize}} {v|humanize";
        assert_eq!(
            render_modifiers(tpl, |field| (field == "v").then(|| "1200".into())),
            tpl
        );
        assert_eq!(
            render_modifiers("{v|humanize}", |field| match field {
                "v" => Some("1200".into()),
                "v|humanize" => Some("literal".into()),
                _ => None,
            }),
            "{v|humanize}"
        );
        assert_eq!(
            render_modifiers(r#"{"value":"{v|humanize}"}"#, |field| (field == "v")
                .then(|| "1200".into())),
            r#"{"value":"1.2k"}"#
        );
    }

    #[test]
    fn unclosed_modifier_does_not_swallow_later_placeholders() {
        let lookup = |field: &str| (field == "v").then(|| "1200".to_string());
        for (tpl, expected) in [
            (
                "{v|humanize fired {v|humanize} {v}",
                "{v|humanize fired 1.2k {v}",
            ),
            (
                r#"{v|formatTimestamp("x} {v|humanize}"#,
                r#"{v|formatTimestamp("x} 1.2k"#,
            ),
            (
                "{v|humanize {v|humanize {v|humanize}",
                "{v|humanize {v|humanize 1.2k",
            ),
            ("{v|humanize", "{v|humanize"),
        ] {
            let prepared = prepare_modifiers(tpl, lookup, |_| false, true);
            assert_eq!(
                prepared.finish(prepared.template.clone()),
                expected,
                "{tpl}"
            );
        }
    }

    #[test]
    fn quoted_format_braces_stay_inert() {
        let tpl = r#"{t|formatTimestamp("{alert_count} %Y \"quoted\"", "UTC")}"#;
        let prepared = prepare_modifiers(
            tpl,
            |field| (field == "t").then(|| "0".into()),
            |_| false,
            false,
        );
        let plain = prepared.template.replace("{alert_count}", "99");
        assert_eq!(prepared.finish(plain), r#"{alert_count} 1970 \"quoted\""#);
    }

    #[test]
    fn json_escaped_quotes_delimit_arguments_like_plain_quotes() {
        let lookup = |field: &str| match field {
            "t" => Some("0".to_string()),
            "v" => Some("1200".to_string()),
            _ => None,
        };
        let raw = r#"{"text":"a={n} t={t|formatTimestamp(\"%Y-%m-%d\",\"UTC\")} p={t|formatTimestamp("%Y")} b={v|humanize}"}"#;
        let prepared = prepare_modifiers(raw, lookup, |_| false, false);
        assert_eq!(
            prepared.finish(prepared.template.clone()),
            r#"{"text":"a={n} t=1970-01-01 p=1970 b=1.2k"}"#
        );

        let embedded = r#"{t|formatTimestamp(\"%Y \\\"q\\\" \\\\ }\")} {v|humanize}"#;
        let prepared = prepare_modifiers(embedded, lookup, |_| false, true);
        assert_eq!(
            prepared.finish(prepared.template.clone()),
            r#"1970 "q" \ } 1.2k"#
        );

        let unicode = r#"{"text":"{t|formatTimestamp(\"%Y\u0022)} {v|humanize}"}"#;
        let prepared = prepare_modifiers(unicode, lookup, |_| false, false);
        assert_eq!(
            prepared.finish(prepared.template.clone()),
            r#"{"text":"1970 1.2k"}"#
        );

        let unclosed = r#"{"text":"{t|formatTimestamp(\"%Y)} {v|humanize}"}"#;
        let prepared = prepare_modifiers(unclosed, lookup, |_| false, false);
        assert_eq!(
            prepared.finish(prepared.template.clone()),
            r#"{"text":"{t|formatTimestamp(\"%Y)} 1.2k"}"#
        );
    }
}
