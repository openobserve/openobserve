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

//! Scrubbing of internal-architecture details and secrets from text that leaves the server.

use std::sync::LazyLock;

use base64::Engine;
use regex::{Captures, NoExpand, Regex};

/// What every secret-shaped value becomes, as in the web client's redactor.
pub const REDACTED: &str = "[redacted]";

// Order matters: paths collapse before the bare-word runtime rule rewrites them.
static INTERNAL_PATTERNS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [
        (r"/data/opencode-workspaces[\w./-]*", "[internal path]"),
        (r"/home/appuser[\w./-]*", "[internal path]"),
        (r"~?/\.config/opencode[\w./-]*", "[internal path]"),
        (r"\bnats://[\w.:@-]+", "[internal endpoint]"),
        (
            r"\bhttps?://(?:127\.0\.0\.1|localhost|0\.0\.0\.0)(?::\d+)?[\w./-]*",
            "[internal endpoint]",
        ),
        (
            r"(?i)\b(?:the\s+)?opencode(?:\s+(?:runtime|server|agent))?\b",
            "the agent runtime",
        ),
        (r"(?i)\bbubblewrap\b", "the sandbox"),
        (r"(?i)\bbwrap\b", "the sandbox"),
        (r"(?i)\bappuser\b", "the service account"),
        (
            r"\b(?:arrow_schema|sqlparser|datafusion)(?:::\w+)+",
            "the query engine",
        ),
        (r"(?i)\bDataFusion\b", "the query engine"),
    ]
    .into_iter()
    .map(|(pattern, replacement)| (Regex::new(pattern).expect("valid pattern"), replacement))
    .collect()
});

// Each pattern keeps its label in group 1; a header value runs to its closing quote or line end.
// ASCII word boundaries match the web client: `用户token=` still starts a label.
static SECRET_TEXT: LazyLock<[Regex; 5]> = LazyLock::new(|| {
    [
        r#"(?i)((?-u:\b)(?:authorization|cookie)(?:\\*["'])?[ \t]*[:=][ \t]*)(?:\\+"(?:[^"\\\r\n]|\\+[^"\\\r\n]|\\{2,}")*(?:\\+")?|"(?:[^"\\]|\\[\s\S]|"")*"|'(?:[^'\\]|\\[\s\S]|'')*'|(?:[= \t]\\+"(?:[^"\\\r\n]|\\+[^"\\\r\n])*\\+"|[= \t]"[^"\r\n]*"|[= \t]'[^'\r\n]*'|[^\r\n"'\\])+)"#,
        r#"(?i)((?:password|passwd|pwd|secret|token|api[-_]?key|access[-_]?key)[a-z0-9_.-]{0,64}(?:\\*["'])?\s*[:=]\s*)(?:\\+"(?:[^"\\\r\n]|\\+[^"\\\r\n]|\\{2,}")*(?:\\+")?|"(?:[^"\\]|\\[\s\S]|"")*"|'(?:[^'\\]|\\[\s\S]|'')*'|[^\s&,;"']+)"#,
        r"()(?-u:\b)(?:AKIA|ASIA)[0-9A-Z]{16}(?-u:\b)",
        r"()(?-u:\b)(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|glpat-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35})",
        r"(?i)(^|[^a-z0-9_-])eyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}",
    ]
    .map(|pattern| Regex::new(pattern).expect("valid pattern"))
});

// A preview keeps the prose after an Authorization value; its own shapes mask cookie headers.
static PREVIEW_AUTHORIZATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)((?-u:\b)authorization\s*[:=]\s*)(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^\s,;]+(?:\s+[^\s,;]+)?)"#)
        .expect("valid pattern")
});

static SCHEME_CREDENTIAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)((?-u:\b)(?:bearer|basic)\s+)([a-z0-9._~+/=-]{8,})").expect("valid pattern")
});

static URL_PASSWORD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(://[^:/@\s]+:)[^@/\s]+@").expect("valid pattern"));

static BASIC_WORD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)((?-u:\b)basic\s+)([a-z0-9+/]{8,}=*)").expect("valid pattern")
});

static BASE64_LENIENT: LazyLock<base64::engine::GeneralPurpose> = LazyLock::new(|| {
    base64::engine::GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        base64::engine::GeneralPurposeConfig::new()
            .with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    )
});

static URL_AUTHORITY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\bhttps?://[^\s/?#'"<>(),;]+"#).expect("valid pattern"));

pub fn redact_rca_details(text: &str, agent_url: &str) -> String {
    let mut text = redact_internal_details(text);
    let agent_url = agent_url.trim_end_matches('/');
    if !agent_url.is_empty() {
        text = text.replace(agent_url, "[internal endpoint]");
    }
    URL_AUTHORITY
        .replace_all(&text, NoExpand("[internal endpoint]"))
        .chars()
        .take(500)
        .collect()
}

/// `text` with every secret shape replaced by `[redacted]`, the same patterns as the web client.
pub fn redact_secrets(text: &str) -> String {
    redact_with(&SECRET_TEXT[0], text)
}

/// [`redact_secrets`] for a tool-result preview, which bounds an Authorization value to two words.
pub fn redact_preview_secrets(text: &str) -> String {
    redact_with(&PREVIEW_AUTHORIZATION, text)
}

/// Scrub internal-architecture details (runtime, paths, endpoints) from outbound text.
pub fn redact_internal_details(text: &str) -> String {
    let mut text = text.to_string();
    for (pattern, replacement) in INTERNAL_PATTERNS.iter() {
        if pattern.is_match(&text) {
            text = pattern
                .replace_all(&text, NoExpand(replacement))
                .into_owned();
        }
    }
    text
}

// A letters-only Basic credential still decodes to "user:pass", which prose never does.
fn is_basic_credential(value: &str) -> bool {
    if value.bytes().filter(|b| *b == b'=').count() > 2 {
        return false;
    }
    let Ok(decoded) = BASE64_LENIENT.decode(value) else {
        return false;
    };
    let printable = decoded.iter().all(|b| (0x20..=0x7e).contains(b));
    printable
        && decoded
            .iter()
            .position(|b| *b == b':')
            .is_some_and(|at| at > 0)
}

fn redact_with(authorization: &Regex, text: &str) -> String {
    let labelled = |c: &Captures| format!("{}{REDACTED}", &c[1]);
    let [_, keyed, aws, tokens, jwt] = &*SECRET_TEXT;
    let mut out = authorization.replace_all(text, labelled).into_owned();
    // A scheme word followed by prose ("Basic authentication failed") is not a credential.
    out = SCHEME_CREDENTIAL
        .replace_all(&out, |c: &Captures| {
            if c[2].bytes().any(|b| !b.is_ascii_alphabetic()) {
                format!("{}{REDACTED}", &c[1])
            } else {
                c[0].to_string()
            }
        })
        .into_owned();
    for pattern in [keyed, aws, tokens, jwt] {
        out = pattern.replace_all(&out, labelled).into_owned();
    }
    out = URL_PASSWORD
        .replace_all(&out, |c: &Captures| format!("{}{REDACTED}@", &c[1]))
        .into_owned();
    BASIC_WORD
        .replace_all(&out, |c: &Captures| {
            if is_basic_credential(&c[2]) {
                format!("{}{REDACTED}", &c[1])
            } else {
                c[0].to_string()
            }
        })
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    // The web client's redactor (web/src/utils/assistant/prompts/redact.ts) reads the same cases;
    // redactCases.ts must match.
    const SHARED_CASES: &str = r#"[
  ["Authorization: Bearer abc.def.ghi-123", "Authorization: [redacted]"],
  ["authorization=Basic dXNlcjpwYXNzd29yZA==", "authorization=[redacted]"],
  ["curl -H 'x' Bearer eyJhbGciOiJIUzI1NiJ9xyz", "curl -H 'x' Bearer [redacted]"],
  ["login failed password=hunter22 for bob", "login failed password=[redacted] for bob"],
  [
    "{\"db_password\": \"s3cr3t\", \"user\": \"bob\"}",
    "{\"db_password\": [redacted], \"user\": \"bob\"}"
  ],
  ["?api_key=AbC123&page=2", "?api_key=[redacted]&page=2"],
  ["key AKIAIOSFODNN7EXAMPLE used", "key [redacted] used"],
  ["jwt eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZDEyMzQ1Ng.dozjgNryP4J3jVmNHl0w5N", "jwt [redacted]"],
  ["https://bob:hunter22@db.example.com/x", "https://bob:[redacted]@db.example.com/x"],
  ["sent basic dXNlcjpwYXNz upstream", "sent basic [redacted] upstream"],
  ["token ghp_abcdefghijklmnopqrstuvwxyz0123456789 leaked", "token [redacted] leaked"],
  ["key sk-abcdefghijklmnopqrstuvwx in env", "key [redacted] in env"],
  [
    "Basic authentication failed for basic plan users",
    "Basic authentication failed for basic plan users"
  ],
  ["Bearer authentication is required", "Bearer authentication is required"],
  [
    "upstream payments returned 502: connection reset after 3 retries",
    "upstream payments returned 502: connection reset after 3 retries"
  ],
  [
    "SELECT count(*) FROM \"default\" WHERE http_status = 502",
    "SELECT count(*) FROM \"default\" WHERE http_status = 502"
  ],
  ["{\"Authorization\": \"opaque0paque\"}", "{\"Authorization\": [redacted]}"],
  ["{'authorization': 'Bearer abc.def.ghi-123'}", "{'authorization': [redacted]}"],
  [
    "{\"password\": \"p\\\"ss word\", \"user\": \"bob\"}",
    "{\"password\": [redacted], \"user\": \"bob\"}"
  ],
  ["password='it\\'s secret' ok", "password=[redacted] ok"],
  ["用户token=abc123 ok", "用户token=[redacted] ok"],
  ["错误Authorization: Bearer abc.def.ghi-123", "错误Authorization: [redacted]"],
  ["Cookie: sid=9f8e7d6c5b4a; theme=dark", "Cookie: [redacted]"],
  ["Set-Cookie: sid=9f8e7d6c5b4a; Path=/; HttpOnly", "Set-Cookie: [redacted]"],
  ["WHERE password = 'it''s s3cret' AND id = 1", "WHERE password = [redacted] AND id = 1"],
  [
    "{\"message\":\"{\\\"Authorization\\\":\\\"opaque0paque\\\",\\\"user\\\":\\\"bob\\\"}\"}",
    "{\"message\":\"{\\\"Authorization\\\":[redacted],\\\"user\\\":\\\"bob\\\"}\"}"
  ],
  [
    "{\"message\":\"{\\\"password\\\":\\\"hunter22\\\",\\\"user\\\":\\\"bob\\\"}\"}",
    "{\"message\":\"{\\\"password\\\":[redacted],\\\"user\\\":\\\"bob\\\"}\"}"
  ],
  [
    "Authorization: opaque0paque\npassword: hunter22",
    "Authorization: [redacted]\npassword: [redacted]"
  ],
  ["Cookie: theme=\"dark\"; session=s3ss10nV4lue", "Cookie: [redacted]"],
  [
    "Authorization: Digest username=\"bob\", realm=\"x\", response=\"6629fae49393a053\"",
    "Authorization: [redacted]"
  ],
  ["Authorization: Token \"abc123xyz\"", "Authorization: [redacted]"],
  [
    "{\"headers\":\"Cookie: pref=\\\"a\\\"; sid=zzz999\", \"user\":\"bob\"}",
    "{\"headers\":\"Cookie: [redacted]\", \"user\":\"bob\"}"
  ],
  [
    "{\"msg\":\"{\\\\\\\"authorization\\\\\\\":\\\\\\\"Token opaqueV4lue\\\\\\\",\\\\\\\"u\\\\\\\":1}\"}",
    "{\"msg\":\"{\\\\\\\"authorization\\\\\\\":[redacted]\"}"
  ],
  [
    "{\"password\": \"pa\\\"SECRETTAIL\", \"user\": \"bob\"}",
    "{\"password\": [redacted], \"user\": \"bob\"}"
  ],
  ["Authorization: \"Bearer ab\\\"SECRETTAIL\" ok", "Authorization: [redacted] ok"],
  ["éBearer abc123.def456x sent", "éBearer [redacted] sent"],
  [
    "{\"password\": \"ab\\\ncd\", \"user\": \"bob\"}",
    "{\"password\": [redacted], \"user\": \"bob\"}"
  ]
]"#;

    #[test]
    fn secrets_are_redacted_like_the_web_client() {
        let cases: Vec<(String, String)> = serde_json::from_str(SHARED_CASES).unwrap();
        assert!(cases.len() >= 10);
        for (input, output) in cases {
            assert_eq!(redact_secrets(&input), output, "{input}");
        }
    }

    #[test]
    fn a_basic_word_that_does_not_decode_to_a_credential_stays() {
        assert_eq!(redact_secrets("basic abcdefgh"), "basic abcdefgh");
    }

    #[test]
    fn internal_runtime_paths_and_endpoints_are_scrubbed() {
        assert_eq!(
            redact_internal_details("the opencode server at /home/appuser/x"),
            "the agent runtime at [internal path]"
        );
        assert_eq!(
            redact_internal_details(
                "GET http://127.0.0.1:4096/session failed via nats://nats:4222"
            ),
            "GET [internal endpoint] failed via [internal endpoint]"
        );
        assert_eq!(
            redact_internal_details("DataFusion error in bwrap: sqlparser::parser::ParserError"),
            "the query engine error in the sandbox: the query engine"
        );
        assert_eq!(
            redact_internal_details("datafusion::common::DataFusionError: bad plan"),
            "the query engine: bad plan"
        );
        assert_eq!(
            redact_internal_details("no internal detail here"),
            "no internal detail here"
        );
    }
}
