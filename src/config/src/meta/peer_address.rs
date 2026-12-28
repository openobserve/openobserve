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

//! How an address is written in a span's peer attributes once ingest has normalised it.

/// A host as ingest stores it: its key without port or trailing dot, and the port it carried.
pub struct HostKey {
    pub key: String,
    pub port: Option<i64>,
}

pub fn normalize_host(value: &str) -> Option<HostKey> {
    let lowered = value.trim().to_ascii_lowercase();
    let host = strip_port(&lowered);
    let port = (host.len() < lowered.len())
        .then(|| lowered.rsplit(':').next().and_then(parse_port))
        .flatten();
    // the FQDN root dot goes after the port, so `host.:8080` and `host` end up on the same key
    let key = host.trim_end_matches('.').to_string();
    (!key.is_empty()).then_some(HostKey { key, port })
}

pub fn parse_port(value: &str) -> Option<i64> {
    value
        .trim()
        .parse::<u16>()
        .ok()
        .filter(|port| *port > 0)
        .map(i64::from)
}

/// Strip a trailing `:port` from a host value. Handles bracketed IPv6
/// (`[::1]:6379` → `::1`) and leaves bare IPv6 addresses untouched.
pub fn strip_port(host: &str) -> &str {
    if let Some(rest) = host.strip_prefix('[')
        && let Some(end) = rest.find(']')
    {
        return &rest[..end];
    }
    if let Some(idx) = host.rfind(':')
        && !host[..idx].contains(':')
        && !host[idx + 1..].is_empty()
        && host[idx + 1..].bytes().all(|b| b.is_ascii_digit())
    {
        return &host[..idx];
    }
    host
}

/// An address as ingest stores it in `infer_peer_key`, so both sides of a match are equal strings.
pub fn normalized_address(value: &str) -> Option<String> {
    normalize_host(value).map(|host| host.key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_normalized_address_is_the_key_ingest_stores() {
        for (raw, key) in [
            (" DB.Corp.Example.com.:5432 ", Some("db.corp.example.com")),
            ("10.0.3.7:9100", Some("10.0.3.7")),
            ("[::1]:6379", Some("::1")),
            ("orders-db", Some("orders-db")),
            ("  ", None),
        ] {
            assert_eq!(normalized_address(raw).as_deref(), key, "{raw}");
        }
    }
}
