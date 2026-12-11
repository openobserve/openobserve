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

//! Moves each synthetics environment's OpenFGA tuples from its name to its id.

use infra::table::synthetics_environments::{self, SyntheticsEnvironmentRecord};
use o2_openfga::{authorizer, config::get_config as get_ofga_config, meta::mapping::OFGA_MODELS};
use sea_orm::ConnectionTrait;

/// Grants used to sit on `synthetic_environment:<name>`. Keyed by id, a renamed environment
/// keeps them, and two orgs with the same name no longer share one object. The global
/// environment keeps `synthetic_environment:global`. A rerun finds nothing left to move.
pub async fn migrate_synthetic_environment_ids<C: ConnectionTrait>(
    db: &C,
) -> Result<(), anyhow::Error> {
    if !get_ofga_config().enabled {
        return Ok(());
    }
    let key = OFGA_MODELS.get("synthetic_environment").unwrap().key;
    let envs = synthetics_environments::list_all(db).await?;
    let mut moved = 0;
    for env in envs.iter().filter(|env| needs_move(env)) {
        authorizer::authz::rename_object(
            std::slice::from_ref(&env.org_id),
            &format!("{key}:{}", env.name),
            &format!("{key}:{}", env.fga_key()),
            false,
        )
        .await?;
        moved += 1;
    }
    log::info!(
        "[OFGA:Local] moved any name grants of {moved} synthetics environments to their ids"
    );
    Ok(())
}

/// The global environment keeps its object, and a row whose id is its name has nothing to move.
fn needs_move(env: &SyntheticsEnvironmentRecord) -> bool {
    env.fga_key() != env.name
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(id: &str, name: &str, is_global: bool) -> SyntheticsEnvironmentRecord {
        SyntheticsEnvironmentRecord {
            id: id.into(),
            org_id: "acme".into(),
            name: name.into(),
            description: String::new(),
            owner: None,
            is_global,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn only_a_non_global_environment_moves_from_name_to_id() {
        assert!(needs_move(&env("2Zx9abc", "prod", false)));
        assert!(needs_move(&env("acme/prod", "prod", false)));
        assert!(!needs_move(&env("global_acme", "global", true)));
    }
}
