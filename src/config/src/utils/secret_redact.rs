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

//! Redaction of values that are surely live credentials, by their shape or their exact field name.

use std::{borrow::Cow, sync::LazyLock};

use base64::{
    Engine, alphabet,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig},
};
use regex::{Captures, Regex};
use serde_json::{Map, Value};

use crate::{meta::fleet::FLEET_TOKEN_PREFIX, utils::delegation};

const REDACTED: &str = "[REDACTED]";

/// Prefixes of O2-minted tokens; those minted in crates above `config` are spelled out.
const O2_TOKEN_PREFIXES: &[&str] = &[
    delegation::TOKEN_PREFIX,
    FLEET_TOKEN_PREFIX,
    "o2oi_",
    "o2iat_",
    "o2syn_",
    "o2wh_",
    "whsec_",
    "o2mr_",
    "o2rq.",
    "o2dc.",
];

/// Credential field and header names, compared lowercased without `-` and `_`.
const CREDENTIAL_NAMES: &[&str] = &[
    "password",
    "passwd",
    "secret",
    "clientsecret",
    "apikey",
    "accesstoken",
    "refreshtoken",
    "idtoken",
    "sessiontoken",
    "privatekey",
    "passcode",
    "authorization",
    "proxyauthorization",
    "cookie",
    "setcookie",
    "xapikey",
    "xauthtoken",
];

/// Exact, lowercased and percent-decoded; `key`, `code`, `auth` and the public RUM
/// `o2-api-key` are not credentials.
const CREDENTIAL_PARAMS: &[&str] = &[
    "token",
    "access_token",
    "refresh_token",
    "id_token",
    "password",
    "passwd",
    "secret",
    "client_secret",
    "api_key",
    "apikey",
    "sig",
    "signature",
    "x-amz-signature",
    "x-amz-credential",
    "x-amz-security-token",
    "x-goog-signature",
    "x-goog-credential",
];

/// RFC 7617 credentials are standard base64; some clients drop the padding.
const BASIC_BASE64: GeneralPurpose = GeneralPurpose::new(
    &alphabet::STANDARD,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

/// JWT parts are unpadded base64url.
const JWT_BASE64: GeneralPurpose = GeneralPurpose::new(
    &alphabet::URL_SAFE,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

static TOKEN_SHAPES: LazyLock<Regex> = LazyLock::new(|| {
    let o2 = O2_TOKEN_PREFIXES
        .iter()
        .copied()
        .map(regex::escape)
        .collect::<Vec<_>>()
        .join("|");
    let patterns = [
        format!(r"\b(?:{o2})[A-Za-z0-9._~+/=-]{{16,}}"),
        r"\bxox[abposr]-[A-Za-z0-9-]{10,}".to_string(),
        r"\bxapp-[A-Za-z0-9-]{10,}".to_string(),
        r"\bgh[pos]_[A-Za-z0-9]{20,}".to_string(),
        r"\bgithub_pat_[A-Za-z0-9_]{20,}".to_string(),
        r"\bglpat-[A-Za-z0-9_-]{20,}".to_string(),
        r"\bsk-[A-Za-z0-9_-]{20,}".to_string(),
        r"\b[sr]k_live_[A-Za-z0-9]{10,}".to_string(),
        r"\bAIza[0-9A-Za-z_-]{35}".to_string(),
        r"\b(?:IQoJb3JpZ2lu|FwoGZXIvYXdz)[A-Za-z0-9+/=]{20,}".to_string(),
        r"\b(?P<jwt>eyJ[A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+".to_string(),
        r"(?s:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|\z))"
            .to_string(),
        r"\b(?i:basic)\s+(?P<basic>[A-Za-z0-9+/]+=*)".to_string(),
        r"\b(?i:bearer)\s+[A-Za-z0-9._~+/-]+=*".to_string(),
    ];
    Regex::new(&patterns.join("|")).expect("valid pattern")
});

static URL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\b[a-z][a-z0-9+.-]*://[^\s"'<>\\]+"#).expect("valid pattern")
});

/// A query or fragment parameter anywhere: full URLs, relative paths and request lines.
static PARAM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?P<name>[?&#][^=&#?\s"'<>\\]+=)(?P<value>[^&#\s"'<>\\]+)"#)
        .expect("valid pattern")
});

/// Redact `v` in place: every string as `redact_text`, credential-named values blanked.
pub fn redact_value(v: &mut Value) {
    match v {
        Value::String(s) => redact_string(s),
        Value::Array(items) => items.iter_mut().for_each(redact_value),
        Value::Object(map) => redact_object(map),
        _ => {}
    }
}

/// `s` with token shapes, URL passwords, webhook paths and credential parameters replaced.
pub fn redact_text(s: &str) -> Cow<'_, str> {
    let tokens = TOKEN_SHAPES.replace_all(s, redact_token);
    replaced(replaced(tokens, &URL, redact_url), &PARAM, redact_param)
}

/// `text` after `re`, still borrowed when nothing matched.
fn replaced<'a>(text: Cow<'a, str>, re: &Regex, rep: fn(&Captures) -> String) -> Cow<'a, str> {
    let clean = match re.replace_all(&text, rep) {
        Cow::Owned(clean) => Some(clean),
        Cow::Borrowed(_) => None,
    };
    clean.map_or(text, Cow::Owned)
}

/// A string holding JSON gets the field-name rules too; it is rewritten only when that changes it.
fn redact_string(s: &mut String) {
    if s.trim_start().starts_with(['{', '['])
        && let Ok(mut inner) = serde_json::from_str::<Value>(s)
    {
        let before = inner.clone();
        redact_value(&mut inner);
        if inner != before {
            *s = inner.to_string();
        }
        return;
    }
    if let Cow::Owned(clean) = redact_text(s) {
        *s = clean;
    }
}

fn redact_object(map: &mut Map<String, Value>) {
    // `{"name": "api_key", "value": …}` lists hide the credential name from the value's own key.
    let secret_entry = ["key", "name"]
        .iter()
        .filter_map(|field| map.get(*field)?.as_str())
        .any(is_credential_name);
    for (key, value) in map.iter_mut() {
        if is_credential_name(key) || (secret_entry && key == "value") {
            blank(value);
        } else {
            redact_value(value);
        }
    }
}

/// Server-masked values (`abcd****`) are already safe and stay as the app shows them.
fn blank(v: &mut Value) {
    match v {
        Value::String(s) if !s.is_empty() && !s.contains("****") => *s = REDACTED.to_string(),
        Value::Array(items) => items.iter_mut().for_each(blank),
        Value::Object(map) => map.values_mut().for_each(blank),
        _ => {}
    }
}

fn is_credential_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let bare = lower.replace(['-', '_'], "");
    // `o2-api-key` carries the RUM key, which every page source shows.
    bare != "o2apikey"
        && (lower.ends_with("-api-key")
            || lower.ends_with("_api_key")
            || CREDENTIAL_NAMES.contains(&bare.as_str()))
}

fn redact_token(caps: &Captures) -> String {
    let keep = match (caps.name("basic"), caps.name("jwt")) {
        (Some(word), _) => !is_basic_credential(word.as_str()),
        (_, Some(header)) => !is_jwt_header(header.as_str()),
        _ => false,
    };
    if keep {
        caps[0].to_string()
    } else {
        REDACTED.to_string()
    }
}

/// RFC 7617: a Basic credential is base64 of `user-id:password`, so other words are prose.
fn is_basic_credential(word: &str) -> bool {
    BASIC_BASE64
        .decode(word)
        .is_ok_and(|bytes| bytes.contains(&b':'))
}

/// A JWT's first part is a JSON header that names its `alg`.
fn is_jwt_header(part: &str) -> bool {
    JWT_BASE64
        .decode(part)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .is_some_and(|header| header.get("alg").is_some())
}

fn redact_url(caps: &Captures) -> String {
    let found = &caps[0];
    let url = found.trim_end_matches(|c: char| ".,;:!?)".contains(c));
    match clean_url(url) {
        Some(clean) => clean + &found[url.len()..],
        None => found.to_string(),
    }
}

/// `url` without its userinfo password or webhook path, or `None` when it carries neither.
fn clean_url(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    let (authority, path_etc) = rest.split_at(rest.find(['/', '?', '#']).unwrap_or(rest.len()));
    let (userinfo, host_port) = authority
        .rsplit_once('@')
        .map_or((None, authority), |(user, host)| (Some(user), host));
    let host = host_port
        .rsplit_once(':')
        .map_or(host_port, |(host, _)| host)
        .to_ascii_lowercase();
    let path = &path_etc[..path_etc.find(['?', '#']).unwrap_or(path_etc.len())];
    if is_webhook(&host, path) {
        return Some(format!("{scheme}://{host_port}/{REDACTED}"));
    }
    let (user, _) = userinfo?.split_once(':')?;
    Some(format!(
        "{scheme}://{user}:{REDACTED}@{host_port}{path_etc}"
    ))
}

/// Webhooks whose path is the credential itself; only their origin is safe to show.
fn is_webhook(host: &str, path: &str) -> bool {
    (is_host(host, "hooks.slack.com") && path.len() > 1)
        || is_host(host, "webhook.office.com")
        || ((is_host(host, "discord.com") || is_host(host, "discordapp.com"))
            && path.contains("/api/webhooks/"))
        || (is_host(host, "api.telegram.org") && path.starts_with("/bot"))
        || (is_host(host, "chat.googleapis.com")
            && path.starts_with("/v1/spaces/")
            && path.contains("/messages"))
        || (is_host(host, "pagerduty.com")
            && (path.contains("/integration/")
                || path.starts_with("/generic/2010-04-15/create_event.json")))
}

/// `host` is `domain` or a subdomain of it, never a look-alike such as `not<domain>`.
fn is_host(host: &str, domain: &str) -> bool {
    host.strip_suffix(domain)
        .is_some_and(|rest| rest.is_empty() || rest.ends_with('.'))
}

fn redact_param(caps: &Captures) -> String {
    let name = &caps["name"];
    let raw = &name[1..name.len() - 1];
    let decoded = urlencoding::decode(raw)
        .map_or_else(|_| raw.to_ascii_lowercase(), |n| n.to_ascii_lowercase());
    if CREDENTIAL_PARAMS.contains(&decoded.as_str()) {
        format!("{name}{REDACTED}")
    } else {
        caps[0].to_string()
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    // Fixtures are assembled at runtime so secret scanners do not flag this file.
    fn fake(prefix: &str) -> String {
        format!("{prefix}{}", "Ab3Xy9Qz".repeat(4))
    }

    #[test]
    fn each_rule_redacts_its_secret_and_leaves_benign_values() {
        let tokens = O2_TOKEN_PREFIXES
            .iter()
            .copied()
            .chain([
                "xoxb-",
                "xoxp-",
                "xapp-",
                "ghp_",
                "gho_",
                "ghs_",
                "github_pat_",
                "glpat-",
                "sk-",
                "sk_live_",
                "rk_live_",
                "IQoJb3JpZ2lu",
                "FwoGZXIvYXdz",
            ])
            .map(fake)
            .chain([
                format!("AIza{}", &"Ab3Xy9Qz-_".repeat(4)[..35]),
                format!("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1In0.{}", "c2lnbmF0dXJl"),
                format!(
                    "-----BEGIN {0}PRIVATE KEY-----\nMIIBOg\n-----END {0}PRIVATE KEY-----",
                    "RSA "
                ),
                format!("Basic {}", "dXNlcjpwYXNz"),
                format!("Basic {}", "dXNlcjpwYXM"),
                format!("Bearer {}", "abc.DEF123"),
                format!("Bearer {}", "abcdefghijklmnopqrstuvwxyz"),
                "Bearer token".to_string(),
            ]);
        let mut rows: Vec<(Value, Value)> = tokens
            .map(|t| {
                (
                    json!(format!("sent {t} once")),
                    json!("sent [REDACTED] once"),
                )
            })
            .collect();
        let hooks = [
            ("https://hooks.slack.com", "/services/T0/B0/x"),
            (
                "https://acme.webhook.office.com",
                "/webhookb2/a@b/IncomingWebhook/1/2",
            ),
            ("https://discord.com", "/api/webhooks/1/x"),
            ("https://api.telegram.org", "/bot1:x/sendMessage"),
            (
                "https://chat.googleapis.com",
                "/v1/spaces/A/messages?key=k&token=t",
            ),
            ("https://events.pagerduty.com", "/integration/abc/enqueue"),
            (
                "https://events.pagerduty.com",
                "/generic/2010-04-15/create_event.json",
            ),
        ];
        for (origin, path) in hooks {
            rows.push((
                json!(format!("to {origin}{path}.")),
                json!(format!("to {origin}/[REDACTED].")),
            ));
        }
        let sts = fake("IQoJb3JpZ2lu");
        rows.extend([
            (json!("ends with Basic dXNlcjpwYXNz."), json!("ends with [REDACTED].")),
            (json!("postgres://admin:pw@db:5432/app"), json!("postgres://admin:[REDACTED]@db:5432/app")),
            (
                json!("https://b.s3.amazonaws.com/a?X-Amz-Expires=300&X-Amz-Credential=c&X-Amz-Signature=9f&part=1"),
                json!("https://b.s3.amazonaws.com/a?X-Amz-Expires=300&X-Amz-Credential=[REDACTED]&X-Amz-Signature=[REDACTED]&part=1"),
            ),
            (
                json!("https://a.blob.core.windows.net/c?sv=2022&se=2026&sp=r&sig=x"),
                json!("https://a.blob.core.windows.net/c?sv=2022&se=2026&sp=r&sig=[REDACTED]"),
            ),
            (
                json!("https://x.example/a?%74oken=s&X%2DAmz%2DDate=1&page=2"),
                json!("https://x.example/a?%74oken=[REDACTED]&X%2DAmz%2DDate=1&page=2"),
            ),
            (
                json!("GET /x?token=abc&page=2 HTTP/1.1; POST /a#access_token=t"),
                json!("GET /x?token=[REDACTED]&page=2 HTTP/1.1; POST /a#access_token=[REDACTED]"),
            ),
            (
                json!({"headers": {"Authorization": "x", "DD-API-KEY": "k", "X-Team": ["ops"]}}),
                json!({"headers": {"Authorization": "[REDACTED]", "DD-API-KEY": "[REDACTED]", "X-Team": ["ops"]}}),
            ),
            (
                json!({"http_headers": [{"key": "X-Id", "value": "a"}, {"name": "Cookie", "value": "b"}]}),
                json!({"http_headers": [{"key": "X-Id", "value": "a"}, {"name": "Cookie", "value": "[REDACTED]"}]}),
            ),
            (
                json!({"a": {"Proxy-Authorization": "x", "set-cookie": ["s"], "x-api-key": "k", "X-Auth-Token": "t", "region": "us"}}),
                json!({"a": {"Proxy-Authorization": "[REDACTED]", "set-cookie": ["[REDACTED]"], "x-api-key": "[REDACTED]", "X-Auth-Token": "[REDACTED]", "region": "us"}}),
            ),
            (
                json!({"passcode": "p", "client_secret": "s", "Session-Token": "t", "private_key": "k", "env": [{"name": "API_KEY", "value": "k"}], "token": fake("o2ft_")}),
                json!({"passcode": "[REDACTED]", "client_secret": "[REDACTED]", "Session-Token": "[REDACTED]", "private_key": "[REDACTED]", "env": [{"name": "API_KEY", "value": "[REDACTED]"}], "token": "[REDACTED]"}),
            ),
            (
                json!({"body": json!({"Credentials": {"SessionToken": sts, "AccessKeyId": "ASIA0000"}, "password": "p"}).to_string()}),
                json!({"body": json!({"Credentials": {"SessionToken": "[REDACTED]", "AccessKeyId": "ASIA0000"}, "password": "[REDACTED]"}).to_string()}),
            ),
        ]);
        let benign = json!({
            "url": "https://example.com/api/default/streams?type=logs#top",
            "destination": "https://h/api/default/k8s_container_restarts_by_namespace_total/_json",
            "blog": "https://h/blog/how-to-monitor-kubernetes-clusters-with-opentelemetry-collector/",
            "lookalikes": "https://notpagerduty.com/integration/metrics https://notdiscord.com/api/webhooks/1/x https://nothooks.slack.com/services/T0 https://webhook.office.com.evil.io/x https://xapi.telegram.org/bot1:x https://xchat.googleapis.com/v1/spaces/A/messages",
            "link": "https://x.example/u/550e8400-e29b-41d4-a716-446655440000/Zx81kQpL0aB7wE3rT6yU9iO2/a3f9c2e",
            "rum": "https://h/rum/v1/default/logs?o2-api-key=rumAb3Xy9Qz00&ddsource=browser",
            "id": "7f9c2ba4e88f827d616045507605853ed73b8093",
            "stream": "k8s_logs_default",
            "message": "Basic authentication failed for o2ft_Qm7x; Basic credentials are required",
            "not_a_jwt": "eyJmb28iOiJiYXIifQ.eyJzdWIiOiJ1In0.c2ln",
            "headers": {"content-type": "text/javascript", "o2-api-key": "rumAb3Xy9Qz00"}, // gitleaks:allow
            "useridentity_accesskeyid": format!("ASIA{}", "Q7X2".repeat(4)),
            "responseelements_credentials_credentialsissuedto": "arn:aws:iam::000000000000:role/app",
            "rum_token": "r",
            "auth": "sso",
            "password": "abcd****",
            "body": "{\"user\":\"u\", \"note\": \"kept as sent\"}",
            "token": "",
        });
        rows.push((benign.clone(), benign));
        for (input, expected) in rows {
            let mut value = input.clone();
            redact_value(&mut value);
            assert_eq!(value, expected, "{input}");
            if let Value::String(text) = &input {
                assert_eq!(redact_text(text), expected.as_str().unwrap(), "{input}");
            }
        }
    }
}
