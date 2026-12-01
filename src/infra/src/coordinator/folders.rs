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

use config::meta::folder::FolderType;

use crate::{
    errors::Error,
    table::folders::{cache, folder_type_from_i16, folder_type_into_i16},
};

pub const FOLDERS_WATCH_PREFIX: &str = "/folders/";

/// The type is the stored i16, so the key matches the `folders.type` column.
pub fn key(org_id: &str, folder_type: FolderType, folder_id: &str) -> String {
    let folder_type = folder_type_into_i16(folder_type);
    format!("{FOLDERS_WATCH_PREFIX}{org_id}/{folder_type}/{folder_id}")
}

/// A folder was created or renamed.
pub async fn emit_put_event(
    org_id: &str,
    folder_type: FolderType,
    folder_id: &str,
) -> Result<(), Error> {
    super::emit_put(&key(org_id, folder_type, folder_id)).await
}

/// Parses a [`key`] back into `(org, type, folder_id)`.
pub fn parse_key(key: &str) -> Option<(&str, FolderType, &str)> {
    let rest = key.strip_prefix(FOLDERS_WATCH_PREFIX)?;
    let (org_id, rest) = rest.split_once('/')?;
    let (folder_type, folder_id) = rest.split_once('/')?;
    let folder_type = folder_type_from_i16(folder_type.parse().ok()?)?;
    (!org_id.is_empty() && !folder_id.is_empty()).then_some((org_id, folder_type, folder_id))
}

/// A folder was deleted; also removes the key a put left in the coordinator.
/// Forgets it on this node first, since every delete path, enterprise ones included, emits here.
pub async fn emit_delete_event(
    org_id: &str,
    folder_type: FolderType,
    folder_id: &str,
) -> Result<(), Error> {
    cache::remove(org_id, folder_type, folder_id).await;
    super::emit_delete(&key(org_id, folder_type, folder_id)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_names_org_type_and_folder() {
        assert_eq!(
            key("acme", FolderType::Alerts, "ops"),
            "/folders/acme/1/ops"
        );
        assert_eq!(
            key("acme", FolderType::Dashboards, "default"),
            "/folders/acme/0/default"
        );
    }

    #[test]
    fn parse_key_inverts_key_and_rejects_malformed_keys() {
        let key = key("acme", FolderType::Fleets, "edge");
        assert_eq!(parse_key(&key), Some(("acme", FolderType::Fleets, "edge")));
        for malformed in [
            "/folders/acme/0",
            "/folders/acme/0/",
            "/folders//0/ops",
            "/folders/acme/99/ops",
            "/folders/acme/x/ops",
            "/dashboards/acme/0/ops",
        ] {
            assert_eq!(parse_key(malformed), None, "{malformed}");
        }
    }
}
