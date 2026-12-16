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

//! Who may use which Autobot toolsets, and what one turn may load as its identity.

use crate::authz::rbac_on;

/// The OpenFGA type every Autobot toolset grant is written on.
pub const TOOLSET_OBJECT_TYPE: &str = "ai_toolsets";

/// What an Autobot turn may load as its identity, from [turn_grants].
#[derive(Debug, Clone, PartialEq)]
pub struct TurnGrants {
    /// `ai_toolsets` objects held with GET; `None` is every toolset.
    pub toolsets: Option<Vec<String>>,
    /// `ai_memory` GET: org memory and each granted toolset's; a user's own notes follow `ai`.
    pub shared_memory: bool,
}

impl TurnGrants {
    /// Whether the turn may load toolset `id`; the one check every turn loader applies.
    pub fn may_use(&self, org: &str, id: &str) -> bool {
        is_toolset_permitted(org, id, self.toolsets.as_deref())
    }
}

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

/// A turn uses a toolset only with GET on it (GET loads it and calls its server) and reads org and
/// toolset memory only with `ai_memory` GET; an OpenFGA failure loads neither.
pub async fn turn_grants(org: &str, identity: &str) -> TurnGrants {
    let shared_memory = !rbac_on()
        || crate::auth::check_permissions(
            org,
            org,
            identity,
            "ai_memory",
            "GET",
            None,
            true,
            false,
            false,
        )
        .await;
    match permitted_toolsets(org, identity, "GET").await {
        Ok(toolsets) => TurnGrants {
            toolsets,
            shared_memory,
        },
        Err(e) => {
            log::error!("[autobot] toolset grants of {identity} in org={org} unknown: {e}");
            TurnGrants {
                toolsets: Some(Vec::new()),
                shared_memory: false,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_turn_uses_a_toolset_granted_alone_or_through_the_org_wide_object() {
        let grants = |objects: Option<&[&str]>| TurnGrants {
            toolsets: objects.map(|o| o.iter().map(|o| o.to_string()).collect()),
            shared_memory: false,
        };
        assert!(grants(None).may_use("o1", "a"));
        assert!(!grants(Some(&[])).may_use("o1", "a"));
        let one = grants(Some(&["ai_toolsets:a"]));
        assert!(one.may_use("o1", "a") && !one.may_use("o1", "b"));
        assert!(grants(Some(&["ai_toolsets:_all_o1"])).may_use("o1", "b"));
        assert!(!grants(Some(&["ai_toolsets:_all_o2", "ai_memory:a"])).may_use("o1", "a"));
    }
}
