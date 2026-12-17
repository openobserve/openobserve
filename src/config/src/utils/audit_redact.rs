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
