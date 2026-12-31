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

//! Database Monitoring rollup offsets (design `db-monitoring/dbm-design-doc.md` §5, D3).
//!
//! PER-`(org, stream)` offsets, like the service graph rollup's: combined with the DBM job's
//! never-advance-on-failure rule, one persistently failing stream must block
//! only itself, never the whole fleet. Value format:
//! either `"<offset>"` or `"<offset>;<node_uuid>"` (node = job lock holder).

use crate as db;

pub fn offset_key(org_id: &str, stream_name: &str) -> String {
    format!("/db_monitoring/offsets/{org_id}/{stream_name}")
}

/// Parse a stored offset value into `(offset_micros, node_uuid)`.
/// Empty/missing/unparseable values yield `(0, "")` — a fresh stream.
fn parse_offset_value(value: &str) -> (i64, String) {
    let value = value.trim();
    if value.is_empty() {
        return (0, String::new());
    }
    if let Some((offset, node)) = value.split_once(';') {
        (offset.parse().unwrap_or(0), node.to_string())
    } else {
        (value.parse().unwrap_or(0), String::new())
    }
}

/// Every stream's rollup offset of one org in one read: `stream name → (offset_micros, node_uuid)`.
/// A stream absent from the map is fresh; a read error is not, so it propagates.
pub async fn list_offsets(
    org_id: &str,
) -> Result<std::collections::HashMap<String, (i64, String)>, anyhow::Error> {
    let prefix = format!("/db_monitoring/offsets/{org_id}/");
    let items = db::list(&prefix).await?;
    Ok(items
        .into_iter()
        .filter_map(|(key, value)| {
            let stream = key.strip_prefix(&prefix)?.to_string();
            Some((stream, parse_offset_value(&String::from_utf8_lossy(&value))))
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Per-(org, stream) key — NOT the sibling's single global key. A failing
    // stream's offset is isolated to its own meta entry (design D3).
    #[test]
    fn test_offset_key_is_per_org_and_stream() {
        assert_eq!(
            offset_key("default", "traces_a"),
            "/db_monitoring/offsets/default/traces_a"
        );
        assert_eq!(
            offset_key("org2", "traces_a"),
            "/db_monitoring/offsets/org2/traces_a"
        );
    }

    #[test]
    fn test_parse_offset_value_plain() {
        assert_eq!(
            parse_offset_value("1700000000000000"),
            (1700000000000000, String::new())
        );
    }

    #[test]
    fn test_parse_offset_value_with_node() {
        assert_eq!(
            parse_offset_value("42;node-uuid-1"),
            (42, "node-uuid-1".to_string())
        );
    }

    #[test]
    fn test_parse_offset_value_empty_or_garbage_is_fresh() {
        assert_eq!(parse_offset_value(""), (0, String::new()));
        assert_eq!(parse_offset_value("not-a-number"), (0, String::new()));
        // Garbage offset with a node still surfaces the node (lock survives).
        assert_eq!(parse_offset_value("x;node"), (0, "node".to_string()));
    }
}
