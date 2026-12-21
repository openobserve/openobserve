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

//! Field-name redaction of what the audit trail stores: request bodies and changed objects.

use serde_json::Value;

/// The origin, or `[REDACTED]` when the URL does not parse or its host carries the key.
pub fn url_origin_or_redacted(raw: &str) -> String {
    let origin = super::str::url_origin(raw);
    if origin.is_empty() {
        "[REDACTED]".to_string()
    } else {
        origin
    }
}

pub fn redact_secret_fields(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (name, field) in map.iter_mut() {
                if field.is_boolean() || field.is_null() {
                    continue;
                }
                if let Some(raw) = field.as_str().filter(|_| is_url_field(name)) {
                    *field = Value::String(url_origin_or_redacted(raw));
                } else if is_secret_field(name) {
                    *field = Value::String("[REDACTED]".to_string());
                } else {
                    redact_secret_fields(field);
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(redact_secret_fields),
        _ => {}
    }
}

/// A form body with its credential fields masked and its URL fields cut to their origin.
pub fn redact_form_fields(body: &[u8]) -> String {
    let mut out = url::form_urlencoded::Serializer::new(String::new());
    for (name, value) in url::form_urlencoded::parse(body) {
        append_redacted(&mut out, &name, &value);
    }
    out.finish()
}

/// A query string under the body's name rules; one with no such field is kept byte for byte.
pub fn redact_query(query: &str) -> String {
    let has_secret =
        url::form_urlencoded::parse(query.as_bytes()).any(|(name, _)| is_secret_field(&name));
    if has_secret {
        redact_form_fields(query.as_bytes())
    } else {
        query.to_owned()
    }
}

/// [redact_query] for pairs a handler already decoded: joined as text first, a `&` inside a
/// secret value would split it and leave its tail stored as a field of its own.
pub fn redact_query_pairs<K: AsRef<str>, V: AsRef<str>>(
    pairs: impl IntoIterator<Item = (K, V)>,
) -> String {
    let pairs: Vec<(K, V)> = pairs.into_iter().collect();
    if !pairs.iter().any(|(name, _)| is_secret_field(name.as_ref())) {
        let joined = pairs
            .iter()
            .map(|(name, value)| format!("{}={}", name.as_ref(), value.as_ref()));
        return joined.collect::<Vec<_>>().join("&");
    }
    let mut out = url::form_urlencoded::Serializer::new(String::new());
    for (name, value) in &pairs {
        append_redacted(&mut out, name.as_ref(), value.as_ref());
    }
    out.finish()
}

/// An outbound URL field: its origin says where the server went, the rest can hold the secret.
pub fn is_url_field(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name == "url" || name == "endpoint"
}

/// Whether a field holds a credential; `url`, `endpoint` and headers carry webhook secrets.
pub fn is_secret_field(name: &str) -> bool {
    const SECRET_KEYS: [&str; 9] = [
        "apikey",
        "accesskey",
        "privatekey",
        "routingkey",
        "integrationkey",
        "signingkey",
        "accountkey",
        "encryptionkey",
        "payloadkey",
    ];
    let name = name.to_ascii_lowercase().replace(['-', '_'], "");
    matches!(
        name.as_str(),
        "url" | "endpoint" | "auth" | "authorization" | "cookie" | "passcode" | "pairingcode"
    ) || name.ends_with("headers")
        || name.ends_with("token")
        || name.ends_with("proof")
        || SECRET_KEYS.iter().any(|key| name.ends_with(key))
        || ["password", "secret", "credential"]
            .iter()
            .any(|word| name.contains(word))
}

fn append_redacted(
    out: &mut url::form_urlencoded::Serializer<'_, String>,
    name: &str,
    value: &str,
) {
    if is_url_field(name) {
        out.append_pair(name, &url_origin_or_redacted(value));
    } else if is_secret_field(name) {
        out.append_pair(name, "[REDACTED]");
    } else {
        out.append_pair(name, value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decoded_query_pairs_never_leak_the_tail_of_a_secret_value() {
        for (pairs, want) in [
            (vec![("type", "logs"), ("q", "a b&c")], "type=logs&q=a b&c"),
            (
                vec![("token", "abc&secretvalue"), ("type", "logs")],
                "token=%5BREDACTED%5D&type=logs",
            ),
            (
                vec![("password", "p=1&api_key=k"), ("q", "a b&c")],
                "password=%5BREDACTED%5D&q=a+b%26c",
            ),
        ] {
            assert_eq!(redact_query_pairs(pairs.clone()), want, "{pairs:?}");
        }
    }
}
