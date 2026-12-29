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

//! Which threat-intel-named tables are Security lists, so only they carry the list rules.

use bytes::Bytes;

use super::write_lock::is_guarded;

const MARKER_PREFIX: &str = "security_intel_list/";

/// Whether the list rules apply: only to a table a Security route created or wrote as a list.
pub async fn has_list_rules(org_id: &str, stream_name: &str) -> anyhow::Result<bool> {
    if !is_guarded(stream_name) {
        return Ok(false);
    }
    Ok(db::kv::get_optional(org_id, &key(stream_name))
        .await?
        .is_some())
}

/// Records a threat-intel-named table as a Security list; every later write keeps its rules.
pub async fn mark(org_id: &str, stream_name: &str) -> anyhow::Result<()> {
    if !is_guarded(stream_name) {
        anyhow::bail!("{stream_name} is not a threat-intel list name");
    }
    db::kv::set(org_id, &key(stream_name), Bytes::from_static(b"1")).await
}

/// Forgets the marker with the table, so a later table of the same name starts ordinary.
pub async fn unmark(org_id: &str, stream_name: &str) -> anyhow::Result<()> {
    if !is_guarded(stream_name) {
        return Ok(());
    }
    db::kv::delete(org_id, &key(stream_name)).await
}

fn key(stream_name: &str) -> String {
    format!("{MARKER_PREFIX}{stream_name}")
}
