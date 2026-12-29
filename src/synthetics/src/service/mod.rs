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

//! Check CRUD, secret handling, run listing, locations and probe tokens.
//!
//! Split out of one 2 100-line file on the way over: it was doing four
//! unrelated jobs and the only thing they shared was a database handle.
//!
//! The private-VPC-agent pieces did not come with it. `create_location`'s
//! private arm and the install command a private location hands back are
//! `#[cfg(feature = "enterprise")]` calls into `o2_enterprise`; an OSS build
//! refuses to create a private location rather than creating one that no agent
//! can ever serve.

use std::collections::{HashMap, HashSet};

use config::meta::{
    folder::{DEFAULT_FOLDER, Folder, FolderType},
    synthetics::{
        BrowserConfig, ListSyntheticsParams, Synthetic, SyntheticAuth, SyntheticListItem,
        SyntheticListResponse, SyntheticType, SyntheticVariable, for_each_string_at_path,
        take_strings_at_path,
    },
    synthetics_variables::{
        CheckVariableFootprint, GLOBAL_ENVIRONMENT_NAME, OrgVariableState, ResolvedVariableView,
        ResolvedVariablesGrouped, SharedVariableScope, SplitTarget, SyntheticsEnvironmentRequest,
        SyntheticsEnvironmentView, SyntheticsVariableKind, SyntheticsVariableRequest,
        SyntheticsVariableView, normalize_variable_name, placeholder_names,
        validate_environment_description, validate_environment_request, validate_variable_name,
        validate_variable_request, variable_cap_error,
    },
};
pub use infra::table::synthetics_environments::SyntheticsEnvironmentRecord;
use infra::table::{
    cipher, folders, synthetics_agents, synthetics_checks, synthetics_environments,
    synthetics_jobs, synthetics_locations, synthetics_refs, synthetics_runs, synthetics_variables,
    synthetics_variables::SyntheticsVariableRecord,
};
// ── OpenFGA ───────────────────────────────────────────────────────────────────
//
// OpenFGA is an enterprise capability — `o2_openfga` is an optional dependency
// of every OSS crate that touches it, enabled by the `enterprise` feature. The
// shims below keep the call sites identical in both builds rather than dusting
// `#[cfg]` through the middle of nine functions, and `ofga_enabled()` is a
// compile-time `false` in OSS, so nothing downstream of it is ever reached.
#[cfg(feature = "enterprise")]
pub(crate) use o2_openfga::authorizer::authz::{
    get_ofga_type, remove_object_grants, remove_ownership, remove_parent_relation, set_ownership,
    set_parent_relation,
};
use serde::{Deserialize, Serialize};

/// Whether ownership tuples need maintaining at all.
pub(crate) fn ofga_enabled() -> bool {
    #[cfg(feature = "enterprise")]
    {
        o2_openfga::config::get_config().enabled
    }
    #[cfg(not(feature = "enterprise"))]
    {
        false
    }
}

#[cfg(not(feature = "enterprise"))]
pub(crate) fn get_ofga_type(_key: &str) -> String {
    String::new()
}

#[cfg(not(feature = "enterprise"))]
pub(crate) async fn set_ownership(_org: &str, _obj: &str, _parent: &str, _parent_type: &str) {}

#[cfg(not(feature = "enterprise"))]
pub(crate) async fn remove_ownership(_org: &str, _obj: &str, _parent: &str, _parent_type: &str) {}

#[cfg(not(feature = "enterprise"))]
pub(crate) async fn remove_object_grants(_org: &str, _object: &str) {}

#[cfg(not(feature = "enterprise"))]
pub(crate) async fn set_parent_relation(
    _org: &str,
    _id: &str,
    _ty: &str,
    _parent: &str,
    _parent_ty: &str,
) {
}

#[cfg(not(feature = "enterprise"))]
pub(crate) async fn remove_parent_relation(
    _org: &str,
    _id: &str,
    _ty: &str,
    _parent: &str,
    _parent_ty: &str,
) {
}

pub mod checks;
pub mod composition;
pub mod composition_lock;
pub mod crypto;
pub mod locations;
pub mod runs;
pub mod tokens;
pub mod variables;

pub use checks::*;
pub use crypto::*;
pub use locations::*;
pub use runs::*;
pub use tokens::*;
pub use variables::*;

// ── DB helper ─────────────────────────────────────────────────────────────────

/// Mints this org's default synthetics folder, in THIS region only.
///
/// It deliberately does not broadcast, and broadcasting would not help.
/// `folders::put` upserts on `(org, folder_id, type)` and keeps the row it
/// finds, so a `FolderMessage::Create` carrying this KSUID is *ignored* by any
/// region that has already lazily minted its own `default` — no error, no
/// convergence, and the two primary keys stay different. Which is precisely the
/// case that matters, since this folder is created on demand in whichever
/// region a user first happens to save a check.
///
/// So no cross-region reference may name a folder by primary key: replicated
/// checks carry the folder's public SLUG, and the receiving region resolves it
/// against — or creates it in — its own table.
pub async fn create_default_synthetics_folder(org_id: &str) -> anyhow::Result<Folder> {
    let folder = Folder {
        folder_id: DEFAULT_FOLDER.to_owned(),
        name: "default".to_owned(),
        description: "default".to_owned(),
        icon: None,
    };
    let (_id, folder, created) = folders::get_or_create(org_id, folder, FolderType::Synthetics)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;
    // Register the folder in OpenFGA — writes owningOrg + selfParent so a
    // Type-level "Synthetic Folders" grant cascades to checks in this folder.
    // `get_or_create` is the raw table write (no FGA); the OSS folders API goes
    // through `db::folders::save_folder` which does this, but that crate isn't
    // a dep here, so call set_ownership directly (same effect). Mirrors how
    // `create_default_alerts_folder` registers afolder:default.
    // Only the caller that inserted registers it, so a lost race writes no duplicate tuple.
    if created && ofga_enabled() {
        let obj = format!("{}:{}", get_ofga_type("synthetic_folder"), DEFAULT_FOLDER);
        set_ownership(org_id, &obj, "", "").await;
    }
    Ok(folder)
}

#[cfg(test)]
mod tests {
    /// Every publish helper on this queue: checks and the two config tables.
    /// Assembled at runtime so the searches below cannot match their own text.
    fn any_publish_prefix() -> String {
        ["queue", "synthetics_"].join("::")
    }

    /// Source with every whitespace character removed, so a guard counts the
    /// same whether rustfmt kept it on one line or wrapped it. The OSS
    /// `get_config()` path is long enough that rustfmt always wraps it, and a
    /// test that matched the formatted text would read zero guards as "nothing
    /// to guard".
    fn squeezed(source: &str) -> String {
        source.chars().filter(|c| !c.is_whitespace()).collect()
    }

    /// Spec test 5, following the file it used to live in. With super cluster
    /// off, behaviour must be byte-identical to before that feature: no queue
    /// lookup, no publish. The guard is easy to forget on the next call site,
    /// so it is counted rather than eyeballed — one config read per publish.
    ///
    /// Walks the split rather than one file. `service.rs` became five modules
    /// on the way into OSS, and counting only one of them would let a publish
    /// added to any of the other four through unguarded.
    #[test]
    fn every_broadcast_is_gated_on_super_cluster_being_enabled() {
        const NON_PUBLISH_READS: usize = 2;

        let any = any_publish_prefix();
        // Assembled at runtime, or this line would count as a guard itself.
        let guard = ["super_cluster", "enabled"].join(".");

        let source: String = [
            include_str!("checks.rs"),
            include_str!("composition.rs"),
            include_str!("crypto.rs"),
            include_str!("locations.rs"),
            include_str!("runs.rs"),
            include_str!("tokens.rs"),
            include_str!("variables.rs"),
        ]
        .map(squeezed)
        .join("");

        let publishes = source.matches(&any).count();
        let guards = source.matches(&guard).count();

        assert_eq!(
            publishes, 17,
            "expected 6 check publishes (create/update/delete/set_enabled/bulk-delete/move), 3 \
             location publishes (create/update/delete), 3 probe-token publishes \
             (create/rotate/set_enabled), 4 shared-variable publishes (variable delete, \
             environment put/delete, batch) and the check update a promote writes through the \
             table layer"
        );
        // `location_entry` and `super_cluster_enabled` read the flag without publishing
        assert_eq!(
            guards,
            publishes + NON_PUBLISH_READS,
            "every publish needs its own super-cluster guard"
        );
    }

    /// `run_synthetic_now` only resets `next_run_at`, which is region-local
    /// scheduler state. It sits next to code that does publish, so it is
    /// checked on its own — and on the raw source, because this one slices a
    /// function body out by its newlines.
    #[test]
    fn run_synthetic_now_does_not_publish() {
        let checks = include_str!("checks.rs");
        let start = checks
            .find("pub async fn run_synthetic_now")
            .expect("run_synthetic_now moved");
        let body = &checks[start..];
        // Stop at the next fn of any visibility, or the private helpers below get swept in.
        let end = ["\npub ", "\nasync fn ", "\nfn "]
            .iter()
            .filter_map(|marker| body[1..].find(marker))
            .min()
            .map(|i| i + 1)
            .unwrap_or(body.len());
        assert!(
            !body[..end].contains(&any_publish_prefix()),
            "run_synthetic_now resets region-local state only"
        );
    }

    /// `source` up to its test module, so test fixtures don't count as calls.
    fn production_code(source: &str) -> &str {
        const TEST_ONLY: &str = "\n#[cfg(test)]\n";
        // The attribute also marks single test-only items, which don't end the code.
        let end = source
            .match_indices(TEST_ONLY)
            .map(|(at, _)| at)
            .find(|at| {
                let item = source[at + TEST_ONLY.len()..].lines().next();
                item.is_some_and(|line| line.contains("mod "))
            })
            .unwrap_or(source.len());
        &source[..end]
    }

    /// A folder row written without its OpenFGA tuples is never registered
    /// afterwards, because every later create finds the row and skips them. So
    /// within this service, the raw table write lives only in
    /// `create_default_synthetics_folder`.
    #[test]
    fn folders_are_only_created_where_they_are_registered_in_openfga() {
        const RAW_CREATE: &str = "folders::get_or_create(";

        // Reads the directory, so a new service file is covered without being listed here.
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/src/service");
        let callers: Vec<String> = std::fs::read_dir(dir)
            .expect("service directory")
            .map(|entry| entry.expect("service file").path())
            .filter(|path| path.extension().is_some_and(|ext| ext == "rs"))
            .flat_map(|path| {
                let source = std::fs::read_to_string(&path).expect("service source");
                let calls = production_code(&source).matches(RAW_CREATE).count();
                vec![path.file_name().unwrap().to_string_lossy().into_owned(); calls]
            })
            .collect();
        assert_eq!(
            callers,
            ["mod.rs"],
            "create folders through create_default_synthetics_folder"
        );

        let module = production_code(include_str!("mod.rs"));
        let start = module
            .find("pub async fn create_default_synthetics_folder")
            .expect("create_default_synthetics_folder moved");
        let end = start + module[start..].find("\n}\n").expect("function end");
        let body = &module[start..end];
        assert!(
            body.contains(RAW_CREATE) && body.contains("set_ownership("),
            "the one raw folder write must be the registering one"
        );
    }
}
