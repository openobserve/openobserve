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

use datafusion::{logical_expr::Documentation, prelude::SessionContext};

use super::exec::register_builtin_udfs;

/// Names of every function usable in O2 SQL: the DataFusion built-ins plus
/// the built-in O2 UDFs (per-org VRL functions excluded). Snapshotted once —
/// the registry is static for the process lifetime. Used for did-you-mean
/// suggestions on "Invalid function" errors.
pub fn registered_function_names() -> &'static [String] {
    static NAMES: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    NAMES.get_or_init(|| {
        let mut ctx = SessionContext::new();
        register_builtin_udfs(&ctx);
        // Production contexts register these separately (see flight.rs); without
        // the same call here the whole json_* family is missing from the catalog.
        let _ = datafusion_functions_json::register_all(&mut ctx);
        let state = ctx.state();
        let mut names: Vec<String> = state.scalar_functions().keys().cloned().collect();
        names.extend(state.aggregate_functions().keys().cloned());
        names.extend(state.window_functions().keys().cloned());
        names.sort();
        names.dedup();
        names
    })
}

/// One entry of the SQL function catalog served to the query editor.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, utoipa::ToSchema)]
pub struct CatalogFunction {
    pub name: String,
    /// Argument list, e.g. "(field, k)". Drives the editor's `detail` column.
    pub signature: String,
    /// Prose for the editor's documentation panel. May be empty for upstream
    /// DataFusion functions that carry no documentation of their own.
    pub doc: String,
    /// "udf" | "scalar" | "aggregate" | "window" | "vrl"
    pub kind: String,
    pub deprecated: bool,
}

/// Argument list and prose for a registry function.
///
/// `Signature` has no Display and describes accepted TYPES, not argument names,
/// so DataFusion's own documentation is the only source of a readable argument
/// list: prefer its named arguments, fall back to the paren group of its syntax
/// example, and finally to an opaque placeholder.
fn describe_registry_fn(doc: Option<&Documentation>) -> (String, String) {
    let Some(d) = doc else {
        return ("(...)".to_string(), String::new());
    };
    if let Some(args) = &d.arguments
        && !args.is_empty()
    {
        let names: Vec<&str> = args.iter().map(|(n, _)| n.as_str()).collect();
        return (format!("({})", names.join(", ")), d.description.clone());
    }
    let sig = d
        .syntax_example
        .find('(')
        .map(|i| d.syntax_example[i..].to_string())
        .unwrap_or_else(|| "(...)".to_string());
    (sig, d.description.clone())
}

/// The org-INDEPENDENT half of the catalog: the DataFusion registry (including
/// the JSON family) plus the SQL-rewriter aliases.
///
/// Snapshotted once. Building it means standing up a SessionContext and
/// registering ~350 functions, which is far too much to repeat per HTTP
/// request; `registered_function_names` above caches for the same reason.
fn base_catalog_functions() -> &'static [CatalogFunction] {
    static BASE: std::sync::OnceLock<Vec<CatalogFunction>> = std::sync::OnceLock::new();
    BASE.get_or_init(|| {
        let mut ctx = SessionContext::new();
        register_builtin_udfs(&ctx);
        let _ = datafusion_functions_json::register_all(&mut ctx);
        let state = ctx.state();

        let mut out: Vec<CatalogFunction> = Vec::new();
        let mut push = |name: String, signature: String, doc: String, kind: &str, deprecated| {
            out.push(CatalogFunction {
                name,
                signature,
                doc,
                kind: kind.to_string(),
                deprecated,
            });
        };

        for (name, udf) in state.scalar_functions() {
            let (sig, doc) = describe_registry_fn(udf.documentation());
            push(name.clone(), sig, doc, "scalar", false);
        }
        for (name, udf) in state.aggregate_functions() {
            let (sig, doc) = describe_registry_fn(udf.documentation());
            push(name.clone(), sig, doc, "aggregate", false);
        }
        for (name, udf) in state.window_functions() {
            let (sig, doc) = describe_registry_fn(udf.documentation());
            push(name.clone(), sig, doc, "window", false);
        }

        // Valid SQL that appears in no registry: a rewriter desugars these
        // before planning.
        for alias in crate::sql::rewriter::REWRITER_FUNCTION_ALIASES {
            let target = crate::sql::rewriter::rewriter_alias_target(alias).unwrap_or("match_all");
            push(
                (*alias).to_string(),
                "(term)".to_string(),
                format!("Deprecated alias for `{target}` — rewritten before planning."),
                "udf",
                true,
            );
        }

        out
    })
}

/// Every function this org can call: the shared registry above plus the org's
/// own VRL transforms.
pub fn catalog_functions(org_id: &str) -> Vec<CatalogFunction> {
    // Keyed by name so the result is sorted and deduplicated for free, and so a
    // later insert wins — which is what makes the org's VRL transforms override
    // a same-named builtin, exactly as register_udf does at query time.
    let mut by_name: std::collections::BTreeMap<String, CatalogFunction> = base_catalog_functions()
        .iter()
        .map(|f| (f.name.clone(), f.clone()))
        .collect();

    let org_prefix = format!("{org_id}/");
    for transform in transform::QUERY_FUNCTIONS.iter() {
        if !transform.key().starts_with(&org_prefix) {
            continue;
        }
        let args: Vec<String> = (1..=transform.num_args)
            .map(|i| format!("arg{i}"))
            .collect();
        by_name.insert(
            transform.name.clone(),
            CatalogFunction {
                name: transform.name.clone(),
                signature: format!("({})", args.join(", ")),
                doc: format!(
                    "Organisation VRL function `{}` ({} argument(s)).",
                    transform.name, transform.num_args
                ),
                kind: "vrl".to_string(),
                deprecated: false,
            },
        );
    }

    by_name.into_values().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── tmp/code.md B4 — the function catalog served to the query editor ─────
    //
    // registered_function_names() is the authoritative list. Two gaps were
    // found reviewing it: JSON functions are registered by a SEPARATE call that
    // the snapshot context never made, and functions provided by SQL rewriters
    // never appear in any registry at all.

    #[test]
    fn registered_function_names_includes_o2_udfs() {
        let names = registered_function_names();
        for expected in [
            "str_match",
            "match_all",
            "histogram",
            "spath",
            "arrcount",
            "re_match",
            "cast_to_timestamp",
            "ip_cidr_contains",
            "ip_subnet",
            "is_ipv4",
            "is_ipv6",
            "is_private_ip",
        ] {
            assert!(
                names.iter().any(|n| n == expected),
                "registry is missing the O2 UDF `{expected}`"
            );
        }
    }

    #[test]
    fn default_functions_are_all_registered() {
        let names = registered_function_names();
        for function in crate::datafusion::udf::DEFAULT_FUNCTIONS {
            assert!(
                names.iter().any(|n| n == function.name),
                "DEFAULT_FUNCTIONS lists `{}`, which is not registered",
                function.name
            );
        }
    }

    #[test]
    fn registered_function_names_includes_datafusion_builtins() {
        let names = registered_function_names();
        for expected in ["date_trunc", "coalesce", "concat", "regexp_replace", "abs"] {
            assert!(
                names.iter().any(|n| n == expected),
                "registry is missing the DataFusion builtin `{expected}`"
            );
        }
    }

    #[test]
    fn registered_function_names_includes_json_functions() {
        // Production contexts call datafusion_functions_json::register_all
        // separately (see flight.rs). Without that call here the whole json_*
        // family is absent from the catalog the editor is served.
        let names = registered_function_names();
        for expected in ["json_get", "json_get_str", "json_length"] {
            assert!(
                names.iter().any(|n| n == expected),
                "registry is missing the JSON function `{expected}` — is                  datafusion_functions_json::register_all wired into the snapshot context?"
            );
        }
    }

    #[test]
    fn registered_function_names_is_sorted_and_deduped() {
        let names = registered_function_names();
        assert!(!names.is_empty());
        let mut sorted = names.to_vec();
        sorted.sort();
        sorted.dedup();
        assert_eq!(
            names,
            sorted.as_slice(),
            "names must be sorted and deduplicated"
        );
    }

    #[test]
    fn rewriter_aliases_are_exposed_for_the_catalog() {
        // match_all_raw / match_all_raw_ignore_case are valid user-facing SQL
        // (sql/rewriter/match_all_raw.rs rewrites them to match_all before
        // planning) but appear in NO registry. A catalog built only from the
        // registry would silently drop two functions users rely on today.
        let aliases = crate::sql::rewriter::REWRITER_FUNCTION_ALIASES;
        for expected in ["match_all_raw", "match_all_raw_ignore_case"] {
            assert!(
                aliases.contains(&expected),
                "rewriter alias `{expected}` is not exported for the catalog"
            );
        }
    }

    #[test]
    fn catalog_functions_unions_registry_rewriter_and_json() {
        let catalog = catalog_functions("default");
        let names: Vec<&str> = catalog.iter().map(|f| f.name.as_str()).collect();
        assert!(names.contains(&"match_all"), "registry entry missing");
        assert!(
            names.contains(&"match_all_raw"),
            "rewriter alias missing from the catalog union"
        );
        assert!(names.contains(&"json_get"), "json function missing");
        assert!(names.contains(&"date_trunc"), "datafusion builtin missing");
    }

    #[test]
    fn catalog_functions_returns_structured_entries() {
        // The editor needs more than names: `detail` and `documentation` in the
        // suggest widget come from signature/doc, and the icon from kind.
        let catalog = catalog_functions("default");
        let match_all = catalog
            .iter()
            .find(|f| f.name == "match_all")
            .expect("match_all should be in the catalog");
        assert!(
            !match_all.signature.is_empty(),
            "signature must be populated"
        );
        assert!(!match_all.kind.is_empty(), "kind must be populated");
    }

    #[test]
    fn catalog_functions_flags_rewriter_aliases_deprecated() {
        let catalog = catalog_functions("default");
        let raw = catalog
            .iter()
            .find(|f| f.name == "match_all_raw")
            .expect("match_all_raw should be in the catalog");
        assert!(
            raw.deprecated,
            "rewriter aliases must be flagged deprecated"
        );
        let canonical = catalog.iter().find(|f| f.name == "match_all").unwrap();
        assert!(!canonical.deprecated, "match_all itself is not deprecated");
    }

    #[test]
    fn catalog_functions_serialize_with_every_field_the_editor_needs() {
        // Asserting on the Rust struct does not prove the HTTP body carries the
        // fields: a rename or a skip_serializing_if would pass the struct tests
        // and still ship an empty docs panel.
        let catalog = catalog_functions("default");
        let json = serde_json::to_value(&catalog).expect("catalog must serialize");
        let arr = json.as_array().expect("catalog serializes to an array");

        for entry in arr {
            for field in ["name", "signature", "kind", "deprecated"] {
                assert!(
                    entry.get(field).is_some(),
                    "serialized entry {entry} is missing `{field}`"
                );
            }
        }
    }

    #[test]
    fn every_catalog_entry_has_a_name_kind_and_signature() {
        // Sweeps the WHOLE catalog: a single spot check on match_all would let
        // every DataFusion, JSON, alias or VRL entry ship blank metadata.
        for f in catalog_functions("default") {
            assert!(!f.name.is_empty(), "entry with an empty name");
            assert!(!f.kind.is_empty(), "`{}` has no kind", f.name);
            assert!(!f.signature.is_empty(), "`{}` has no signature", f.name);
        }
    }

    #[test]
    fn catalog_functions_documents_what_only_the_server_can_supply() {
        // Deliberately NOT asserting docs for the O2 UDFs. The frontend catalog
        // carries its own prose for those and wins on merge (it also owns which
        // arguments are columns), so a server-side doc for `match_all` would
        // never be displayed — dead data dressed up as coverage.
        //
        // What the server IS the only source for: the rewriter aliases and the
        // org's VRL transforms.
        let catalog = catalog_functions("default");
        for alias in crate::sql::rewriter::REWRITER_FUNCTION_ALIASES {
            let entry = catalog
                .iter()
                .find(|f| &f.name == alias)
                .unwrap_or_else(|| panic!("`{alias}` missing from the catalog"));
            assert!(
                !entry.doc.is_empty(),
                "rewriter alias `{alias}` must be documented"
            );
            assert!(
                entry.deprecated,
                "rewriter alias `{alias}` must be flagged deprecated"
            );
        }
    }

    #[test]
    fn catalog_functions_surfaces_upstream_documentation_where_it_exists() {
        // Guards the describe() fallback: if it silently returned "(...)" and an
        // empty doc for everything, every other assertion here would still pass.
        let catalog = catalog_functions("default");
        let documented = catalog.iter().filter(|f| !f.doc.is_empty()).count();
        let with_named_args = catalog
            .iter()
            .filter(|f| f.signature != "(...)" && f.signature != "()")
            .count();
        assert!(
            documented > 20,
            "only {documented} entries carry documentation — is describe() reading upstream docs?"
        );
        assert!(
            with_named_args > 20,
            "only {with_named_args} entries have a named argument list"
        );
    }

    #[test]
    fn org_vrl_transforms_are_documented_and_signed() {
        use config::meta::function::Transform;
        transform::QUERY_FUNCTIONS.insert(
            "doc_org/documented_fn".to_string(),
            Transform {
                function: ".".to_string(),
                name: "documented_fn".to_string(),
                params: "row".to_string(),
                num_args: 1,
                trans_type: Some(0),
                streams: None,
            },
        );
        let catalog = catalog_functions("doc_org");
        let entry = catalog
            .iter()
            .find(|f| f.name == "documented_fn")
            .expect("org transform missing");
        assert!(!entry.doc.is_empty(), "org VRL transforms must carry a doc");
        assert!(
            !entry.signature.is_empty(),
            "org VRL transforms must carry a signature"
        );
        transform::QUERY_FUNCTIONS.remove("doc_org/documented_fn");
    }

    #[test]
    fn org_vrl_transform_overrides_a_same_named_builtin() {
        // register_udf lets an org's VRL transform shadow a builtin at query
        // time, so the catalog must report the one that would actually run.
        use config::meta::function::Transform;
        transform::QUERY_FUNCTIONS.insert(
            "shadow_org/concat".to_string(),
            Transform {
                function: ".".to_string(),
                name: "concat".to_string(),
                params: "row".to_string(),
                num_args: 1,
                trans_type: Some(0),
                streams: None,
            },
        );

        let catalog = catalog_functions("shadow_org");
        let entries: Vec<&CatalogFunction> =
            catalog.iter().filter(|f| f.name == "concat").collect();
        assert_eq!(entries.len(), 1, "a shadowed builtin must not appear twice");
        assert_eq!(
            entries[0].kind, "vrl",
            "the org transform is what actually runs, so it is what the catalog must report"
        );

        // Another org still sees the builtin.
        let other = catalog_functions("unrelated_org");
        let builtin = other.iter().find(|f| f.name == "concat").unwrap();
        assert_eq!(builtin.kind, "scalar");

        transform::QUERY_FUNCTIONS.remove("shadow_org/concat");
    }

    #[test]
    fn catalog_functions_is_sorted_and_deduped() {
        let catalog = catalog_functions("default");
        let names: Vec<String> = catalog.iter().map(|f| f.name.clone()).collect();
        let mut sorted = names.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(names, sorted, "catalog must be sorted and deduplicated");
    }

    #[test]
    fn catalog_functions_scopes_vrl_transforms_to_their_own_org() {
        // Org IDs deliberately OVERLAP as substrings. get_all_transform matches
        // with `key().contains(org_id)`, so a fixture like org_alpha/org_beta
        // passes even though "acme" matches the key "acme-prod/...". A prefix
        // match on "{org}/" is what isolation actually requires.
        use config::meta::function::Transform;
        let mk = |name: &str| Transform {
            function: ".".to_string(),
            name: name.to_string(),
            params: "row".to_string(),
            num_args: 1,
            trans_type: Some(0),
            streams: None,
        };
        transform::QUERY_FUNCTIONS.insert("acme/acme_only_fn".to_string(), mk("acme_only_fn"));
        transform::QUERY_FUNCTIONS.insert("acme-prod/prod_only_fn".to_string(), mk("prod_only_fn"));

        let acme: Vec<String> = catalog_functions("acme")
            .iter()
            .map(|f| f.name.clone())
            .collect();
        let prod: Vec<String> = catalog_functions("acme-prod")
            .iter()
            .map(|f| f.name.clone())
            .collect();

        assert!(
            acme.contains(&"acme_only_fn".to_string()),
            "own transform missing"
        );
        assert!(
            !acme.contains(&"prod_only_fn".to_string()),
            "LEAKED acme-prod's VRL transform into acme — substring org matching"
        );
        assert!(
            prod.contains(&"prod_only_fn".to_string()),
            "own transform missing"
        );
        assert!(
            !prod.contains(&"acme_only_fn".to_string()),
            "LEAKED acme's VRL transform into acme-prod"
        );

        // Built-ins are org-independent and must appear for both.
        assert!(acme.contains(&"match_all".to_string()));
        assert!(prod.contains(&"match_all".to_string()));

        transform::QUERY_FUNCTIONS.remove("acme/acme_only_fn");
        transform::QUERY_FUNCTIONS.remove("acme-prod/prod_only_fn");
    }

    #[test]
    fn catalog_functions_marks_vrl_transforms_with_their_own_kind() {
        use config::meta::function::Transform;
        transform::QUERY_FUNCTIONS.insert(
            "org_gamma/gamma_fn".to_string(),
            Transform {
                function: ".".to_string(),
                name: "gamma_fn".to_string(),
                params: "row".to_string(),
                num_args: 2,
                trans_type: Some(0),
                streams: None,
            },
        );
        let catalog = catalog_functions("org_gamma");
        let gamma = catalog
            .iter()
            .find(|f| f.name == "gamma_fn")
            .expect("org transform should be in the catalog");
        assert_eq!(
            gamma.kind, "vrl",
            "org transforms must be distinguishable from builtins"
        );
        // Count the placeholders rather than sniffing for a digit: the previous
        // `contains("2") || !is_empty()` reduced to "non-empty", so even "()"
        // passed for a two-argument transform.
        assert_eq!(
            gamma.signature.matches("arg").count(),
            2,
            "signature must expose one placeholder per declared argument, got {}",
            gamma.signature
        );
        transform::QUERY_FUNCTIONS.remove("org_gamma/gamma_fn");
    }
}
