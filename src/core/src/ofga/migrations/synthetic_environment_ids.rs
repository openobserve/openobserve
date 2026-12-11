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

use std::collections::HashSet;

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
    let ids: HashSet<(&str, &str)> = envs
        .iter()
        .map(|env| (env.org_id.as_str(), env.id.as_str()))
        .collect();
    let mut moved = 0;
    for (env, old_name) in envs
        .iter()
        .filter_map(|env| granted_name(env, &ids).map(|name| (env, name)))
    {
        authorizer::authz::rename_object(
            std::slice::from_ref(&env.org_id),
            &format!("{key}:{old_name}"),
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

/// The name whose grants move to the id. Only an environment created before ids were random
/// (`{org}/{name}`) had name grants, under the name in its id, even if a race renamed it to
/// `<name>.<digest>` before this ran. A newer environment is skipped: a stale `:<name>` grant of
/// a deleted namesake must not reach it. A name that is also an id in the org (a user may name
/// an environment like a KSUID) is skipped too: `:<name>` then holds the other environment's id
/// grants, which must stay where they are.
fn granted_name<'a>(
    env: &'a SyntheticsEnvironmentRecord,
    ids: &HashSet<(&str, &str)>,
) -> Option<&'a str> {
    if env.is_global {
        return None;
    }
    let name = env.id.strip_prefix(&format!("{}/", env.org_id))?;
    let named = env.name == name || env.name == synthetics_environments::loser_name(name, &env.id);
    (named && !ids.contains(&(env.org_id.as_str(), name))).then_some(name)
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
    fn only_an_environment_with_a_legacy_id_moves_from_name_to_id() {
        let ids = HashSet::new();
        assert_eq!(
            granted_name(&env("acme/prod", "prod", false), &ids),
            Some("prod")
        );
        // Recreated after the upgrade: a stale `:prod` grant of the deleted one stays put.
        assert_eq!(granted_name(&env("2Zx9abc", "prod", false), &ids), None);
        assert_eq!(
            granted_name(&env("global_acme", "global", true), &ids),
            None
        );
    }

    #[test]
    fn a_legacy_environment_renamed_by_a_race_still_moves_its_name_grants() {
        let renamed = synthetics_environments::loser_name("prod", "acme/prod");
        let ids = HashSet::new();
        assert_eq!(
            granted_name(&env("acme/prod", &renamed, false), &ids),
            Some("prod")
        );
        assert_eq!(
            granted_name(&env("acme/prod", "prod.other", false), &ids),
            None
        );
    }

    #[test]
    fn a_name_that_is_another_environments_id_keeps_that_environments_grants() {
        let ids = HashSet::from([("acme", "2Zx9KKKK")]);
        assert_eq!(
            granted_name(&env("acme/2Zx9KKKK", "2Zx9KKKK", false), &ids),
            None
        );
        assert_eq!(
            granted_name(
                &env("acme/2Zx9KKKK", "2Zx9KKKK", false),
                &HashSet::from([("other", "2Zx9KKKK")])
            ),
            Some("2Zx9KKKK")
        );
    }
}
