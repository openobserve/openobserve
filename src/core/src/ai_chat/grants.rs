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

//! Who may use which Autobot toolsets.

use crate::authz::rbac_on;

/// The OpenFGA type every Autobot toolset grant is written on.
pub const TOOLSET_OBJECT_TYPE: &str = "ai_toolsets";

pub fn toolset_object(id: &str) -> String {
    format!("{TOOLSET_OBJECT_TYPE}:{id}")
}

/// Every toolset of the org, the object IAM's type-wide Toolsets row grants on.
pub fn all_toolsets_object(org: &str) -> String {
    toolset_object(&format!("_all_{org}"))
}

/// The toolsets `email` holds `verb` on; `None` is every toolset, as for root and with RBAC off.
/// An org admin's list holds the org's `_all_` object.
pub async fn permitted_toolsets(
    org: &str,
    email: &str,
    verb: &str,
) -> anyhow::Result<Option<Vec<String>>> {
    if !rbac_on() {
        return Ok(None);
    }
    db::authz::list_permitted_objects(org, email, verb, TOOLSET_OBJECT_TYPE).await
}

/// Whether a list from [permitted_toolsets] holds toolset `id`; `None` holds every one.
pub fn is_toolset_permitted(org: &str, id: &str, permitted: Option<&[String]>) -> bool {
    crate::auth::is_ofga_object_visible(org, TOOLSET_OBJECT_TYPE, id, permitted)
}
