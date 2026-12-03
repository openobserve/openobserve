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

//! Playwright script checks (`runtime = "playwright-test"`).
//!
//! Pure types and rules shared by the server crates and o2-enterprise. A script
//! check runs customer code on a private agent, so every rule here fails closed.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// `BrowserConfig.runtime` value of a script check, and the `runtime` column of its jobs.
pub const RUNTIME_PLAYWRIGHT_TEST: &str = "playwright-test";

/// Capability type an agent registers when its operator turned script mode on.
pub const CAPABILITY_BROWSER_SCRIPT: &str = "browser-script";

/// Probe token kinds (`synthetics_probe_tokens.kind`).
pub const TOKEN_KIND_PROBE: &str = "probe";
pub const TOKEN_KIND_SCRIPT_AGENT: &str = "script_agent";

/// The Playwright version of the current probe release.
pub const PLAYWRIGHT_RUNNER_VERSION: &str = "1.62.1";
pub const MAX_SCRIPT_SOURCE_BYTES: usize = 256 * 1024;
pub const MAX_SCRIPT_GREP_CHARS: usize = 200;
/// Largest secret value that may reach a script (section 9 of the design).
pub const MAX_SCRIPT_SECRET_BYTES: usize = 4 * 1024;
pub const MAX_SCRIPT_ENV_NAMES: usize = 100;
/// Per attempt: watchdog grace after the journey budget.
pub const SCRIPT_GRACE_MS: i64 = 10_000;
/// Per attempt: report collection and artifact upload deadline.
pub const SCRIPT_COLLECT_MS: i64 = 30_000;
/// Added to the whole job budget for the report and the ack.
pub const SCRIPT_REPORT_SECS: i64 = 60;

pub const ERR_CLOUD: &str = "Playwright scripts are not available on OpenObserve Cloud.";
pub const ERR_DISABLED: &str = "Playwright scripts are off on this server. A server admin can turn them on with ZO_SYNTHETICS_SCRIPTS_ENABLED.";
pub const ERR_PRIVATE_ONLY: &str = "Playwright scripts run only on private locations.";
pub const ERR_HUMAN_ONLY: &str =
    "Playwright script checks can be changed only by a person in the UI or the API.";
pub const ERR_EDITOR_LOST_PERMISSION: &str =
    "The last editor of this script no longer has permission to run scripts.";
pub const ERR_SECRET_TOO_LONG: &str = "A secret used by a Playwright script can be at most 4 KiB.";
pub const ERR_NO_PERMISSION: &str =
    "You need permission to manage synthetics agents to create or edit a Playwright script check.";
pub const ERR_MODE_LOCKED: &str = "config.runtime: the check mode cannot change after save.";

/// The user's script. Stored inside `BrowserConfig.script`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default, ToSchema)]
pub struct BrowserScript {
    /// File name shown in reports and stack traces, for example "checkout.spec.ts".
    pub filename: String,
    pub source: String,
    /// Optional `--grep` pattern to run a subset of tests.
    #[serde(default)]
    pub grep: Option<String>,
    /// Names of shared variables and secrets that the script reads from `process.env`.
    #[serde(default)]
    pub env: Vec<String>,
    /// Optional base64 Ed25519 signature, made by the customer.
    #[serde(default)]
    pub signature: Option<String>,
    /// Revision number that the signature covers. Set by the customer CI.
    #[serde(default)]
    pub signed_revision: Option<u64>,
}

/// Who last changed the script. Server-set from the signed-in user; a request body
/// cannot set it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default, ToSchema)]
pub struct ScriptRevision {
    pub updated_by: String,
    /// UTC microseconds.
    pub updated_at: i64,
    /// Lower-case hex sha256 of `BrowserScript.source`.
    pub sha256: String,
}

/// `true` when the stored browser config is a script check.
pub fn is_script_config(config: &serde_json::Value) -> bool {
    config.get("runtime").and_then(|v| v.as_str()) == Some(RUNTIME_PLAYWRIGHT_TEST)
}

/// The script of a stored config, when it is a script check.
pub fn script_of(config: &serde_json::Value) -> Option<BrowserScript> {
    if !is_script_config(config) {
        return None;
    }
    config
        .get("script")
        .and_then(|s| serde_json::from_value(s.clone()).ok())
}

pub fn source_sha256(source: &str) -> String {
    use sha2::Digest;
    hex::encode(sha2::Sha256::digest(source.as_bytes()))
}

/// `filename` must match `^[A-Za-z0-9._-]{1,100}\.(spec|test)\.(ts|js|mjs)$`.
pub fn validate_filename(name: &str) -> Result<(), String> {
    const SUFFIXES: &[&str] = &[
        ".spec.ts",
        ".spec.js",
        ".spec.mjs",
        ".test.ts",
        ".test.js",
        ".test.mjs",
    ];
    let bad = || {
        "config.script.filename: must look like name.spec.ts (letters, digits, '.', '_' and '-', \
         ending in .spec or .test and .ts, .js or .mjs)"
            .to_string()
    };
    let Some(suffix) = SUFFIXES.iter().find(|s| name.ends_with(*s)) else {
        return Err(bad());
    };
    let stem = &name[..name.len() - suffix.len()];
    if stem.is_empty() || stem.len() > 100 {
        return Err(bad());
    }
    if !stem
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return Err(bad());
    }
    Ok(())
}

const RESERVED_NAMES: &[&str] = &[
    "PATH",
    "HOME",
    "TMPDIR",
    "TZ",
    "LANG",
    "BASH_ENV",
    "ENV",
    "SHELLOPTS",
    "BASHOPTS",
    "PS4",
    "IFS",
    "CDPATH",
    "GCONV_PATH",
];

const RESERVED_PREFIXES: &[&str] = &[
    "NODE_",
    "LD_",
    "PLAYWRIGHT_",
    "PW",
    "O2_",
    "AGENT_",
    "PROBE_",
    "NPM_",
    "UV_",
    "OPENSSL_",
    "SSL_",
    "GLIBC_",
    "MALLOC_",
    "LC_",
    "BASH_FUNC_",
    "PYTHON",
    "PERL",
    "RUBY",
    "GIT_",
];

/// `true` for a name the agent must never set in a script environment.
pub fn is_reserved_env_name(name: &str) -> bool {
    RESERVED_NAMES.contains(&name) || RESERVED_PREFIXES.iter().any(|p| name.starts_with(p))
}

/// Every name in `env` must match `^[A-Z][A-Z0-9_]{0,63}$` and must not be reserved.
pub fn validate_env_name(name: &str) -> Result<(), String> {
    let mut chars = name.chars();
    let shape_ok = name.len() <= 64
        && chars.next().is_some_and(|c| c.is_ascii_uppercase())
        && chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_');
    if !shape_ok {
        return Err(format!(
            "config.script.env: '{name}' is not a valid name (A-Z, 0-9 and '_', starting with a \
             letter, at most 64 characters)"
        ));
    }
    if is_reserved_env_name(name) {
        return Err(format!(
            "config.script.env: '{name}' is reserved and cannot be passed to a script"
        ));
    }
    Ok(())
}

/// Rules on the script alone (section 6, items 3, 4, 8 and 11).
pub fn validate_script(script: &BrowserScript) -> Result<(), String> {
    validate_filename(&script.filename)?;
    if script.source.trim().is_empty() {
        return Err("config.script.source: must not be empty".to_string());
    }
    if script.source.len() > MAX_SCRIPT_SOURCE_BYTES {
        return Err(format!(
            "config.script.source: too large ({} > {MAX_SCRIPT_SOURCE_BYTES} bytes)",
            script.source.len()
        ));
    }
    if let Some(grep) = &script.grep
        && grep.chars().count() > MAX_SCRIPT_GREP_CHARS
    {
        return Err(format!(
            "config.script.grep: at most {MAX_SCRIPT_GREP_CHARS} characters"
        ));
    }
    if script.env.len() > MAX_SCRIPT_ENV_NAMES {
        return Err(format!(
            "config.script.env: too many names ({} > {MAX_SCRIPT_ENV_NAMES})",
            script.env.len()
        ));
    }
    let mut seen = BTreeSet::new();
    for name in &script.env {
        validate_env_name(name)?;
        if !seen.insert(name.as_str()) {
            return Err(format!("config.script.env: duplicate name '{name}'"));
        }
    }
    if let Some(sig) = &script.signature
        && (sig.is_empty() || sig.len() > 256)
    {
        return Err("config.script.signature: must be a base64 Ed25519 signature".to_string());
    }
    if script.signature.is_some() != script.signed_revision.is_some() {
        return Err(
            "config.script: signature and signed_revision must be set together".to_string(),
        );
    }
    Ok(())
}

/// Every `{{NAME}}` placeholder in the target, which reaches the script as `baseURL`.
pub fn target_placeholders(target: &str) -> BTreeSet<String> {
    super::synthetics_variables::placeholder_names(target)
}

/// Target placeholders the script did not list in `env`, sorted; the save refuses any.
pub fn target_names_missing_from_env(target: &str, script: &BrowserScript) -> Vec<String> {
    target_placeholders(target)
        .into_iter()
        .filter(|name| !script.env.contains(name))
        .collect()
}

/// Variable and secret names whose value reaches the script: `env` and target placeholders.
pub fn script_input_names(target: &str, script: &BrowserScript) -> BTreeSet<String> {
    let mut names = target_placeholders(target);
    names.extend(script.env.iter().cloned());
    names
}

/// Whole job budget in milliseconds, the one formula for save, lease and agent:
/// `devices * (attempts * (journey_budget_ms + grace + collect) + retries * retry_wait_ms)`.
pub fn whole_job_budget_ms(
    devices: usize,
    retries: i32,
    wait_before_retry_secs: i32,
    journey_budget_ms: u32,
) -> i64 {
    let devices = i64::try_from(devices.max(1)).unwrap_or(i64::MAX);
    let retries = i64::from(retries.max(0));
    let attempts = retries + 1;
    let per_attempt = i64::from(journey_budget_ms) + SCRIPT_GRACE_MS + SCRIPT_COLLECT_MS;
    let wait = i64::from(wait_before_retry_secs.max(0)) * 1_000;
    devices.saturating_mul(
        attempts
            .saturating_mul(per_attempt)
            .saturating_add(retries.saturating_mul(wait)),
    )
}

/// Lease length of a script job: the whole job budget plus the report time, in seconds.
pub fn script_lease_secs(whole_job_budget_ms: i64) -> i64 {
    (whole_job_budget_ms.max(0) + 999) / 1_000 + SCRIPT_REPORT_SECS
}

/// Facts of one location row that the location gate needs.
#[derive(Debug, Clone)]
pub struct GateLocation<'a> {
    pub kind: &'a str,
    pub enabled: bool,
    pub org_id: &'a str,
    pub pool: &'a str,
}

/// The first gate of section 4: private, enabled, owned by the check's org, pool
/// prefix `private-<org>-`.
pub fn location_gate(check_org: &str, loc: &GateLocation<'_>) -> Result<(), String> {
    if loc.kind != "private" {
        return Err(ERR_PRIVATE_ONLY.to_string());
    }
    let prefix = format!("private-{check_org}-");
    if loc.org_id != check_org || !loc.pool.starts_with(&prefix) || !loc.enabled {
        return Err(ERR_PRIVATE_ONLY.to_string());
    }
    Ok(())
}

/// Step ids become parts of artifact keys, so they must match `^[A-Za-z0-9_-]{1,64}$`.
pub fn is_valid_step_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// `true` when the agent capability object advertises `browser-script`.
pub fn caps_advertise_scripts(caps: Option<&serde_json::Value>) -> bool {
    caps.and_then(|c| c.get("types"))
        .and_then(|t| t.as_array())
        .is_some_and(|types| {
            types
                .iter()
                .any(|v| v.as_str() == Some(CAPABILITY_BROWSER_SCRIPT))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn script() -> BrowserScript {
        BrowserScript {
            filename: "checkout.spec.ts".into(),
            source: "import { test } from '@playwright/test';".into(),
            grep: None,
            env: vec!["SHOP_URL".into()],
            signature: None,
            signed_revision: None,
        }
    }

    #[test]
    fn filename_rule() {
        for ok in ["checkout.spec.ts", "a.test.mjs", "x-y_z.1.spec.js"] {
            assert!(validate_filename(ok).is_ok(), "{ok}");
        }
        for bad in [
            "checkout.ts",
            ".spec.ts",
            "../x.spec.ts",
            "a b.spec.ts",
            "a.spec.tsx",
            &format!("{}.spec.ts", "a".repeat(101)),
        ] {
            assert!(validate_filename(bad).is_err(), "{bad}");
        }
    }

    // AC 39, 52: reserved names are refused.
    #[test]
    fn reserved_env_names_are_refused() {
        for bad in [
            "NODE_OPTIONS",
            "LD_PRELOAD",
            "O2_X",
            "BASH_ENV",
            "PATH",
            "AGENT_API_TOKEN",
            "PWDEBUG",
            "lower",
            "1ABC",
            "A-B",
        ] {
            assert!(validate_env_name(bad).is_err(), "{bad}");
        }
        assert!(validate_env_name("SHOP_PASS").is_ok());
        assert!(validate_env_name(&"A".repeat(65)).is_err());
    }

    #[test]
    fn script_rules() {
        assert!(validate_script(&script()).is_ok());
        let mut s = script();
        s.source = "x".repeat(MAX_SCRIPT_SOURCE_BYTES + 1);
        assert!(validate_script(&s).is_err());
        // AC 70: 201 characters refused, 200 accepted.
        let mut s = script();
        s.grep = Some("g".repeat(201));
        assert!(validate_script(&s).is_err());
        s.grep = Some("g".repeat(200));
        assert!(validate_script(&s).is_ok());
        let mut s = script();
        s.env.push("SHOP_URL".into());
        assert!(validate_script(&s).is_err());
        let mut s = script();
        s.signature = Some("abc".into());
        assert!(validate_script(&s).is_err());
        s.signed_revision = Some(3);
        assert!(validate_script(&s).is_ok());
    }

    #[test]
    fn whole_job_budget_formula() {
        // 2 devices x (2 attempts x (120s + 10s + 30s) + 1 x 5s) = 650s
        assert_eq!(whole_job_budget_ms(2, 1, 5, 120_000), 650_000);
        assert_eq!(script_lease_secs(650_000), 710);
        assert_eq!(whole_job_budget_ms(0, -1, -5, 1_000), 41_000);
    }

    // AC 3: the gate refuses public, other-org and bad-prefix pools.
    #[test]
    fn location_gate_rule() {
        let ok = GateLocation {
            kind: "private",
            enabled: true,
            org_id: "acme",
            pool: "private-acme-lab",
        };
        assert!(location_gate("acme", &ok).is_ok());
        let public = GateLocation {
            kind: "public",
            ..ok.clone()
        };
        assert_eq!(
            location_gate("acme", &public).unwrap_err(),
            ERR_PRIVATE_ONLY
        );
        let other_org = GateLocation {
            org_id: "evil",
            ..ok.clone()
        };
        assert!(location_gate("acme", &other_org).is_err());
        let custom_pool = GateLocation {
            pool: "custom-pool",
            ..ok.clone()
        };
        assert!(location_gate("acme", &custom_pool).is_err());
        // `private-acme-` must not be satisfied by org `acm`.
        assert!(location_gate("acm", &ok).is_err());
        let disabled = GateLocation {
            enabled: false,
            ..ok
        };
        assert!(location_gate("acme", &disabled).is_err());
    }

    // AC 43 server part.
    #[test]
    fn step_id_pattern() {
        assert!(is_valid_step_id("a1_b-C"));
        assert!(!is_valid_step_id("../x"));
        assert!(!is_valid_step_id(""));
        assert!(!is_valid_step_id(&"a".repeat(65)));
    }

    #[test]
    fn target_names_outside_env_are_listed() {
        let s = BrowserScript {
            env: vec!["SHOP_HOST".into()],
            ..Default::default()
        };
        assert_eq!(
            target_names_missing_from_env("https://{{SHOP_HOST}}/{{REGION}}", &s),
            vec!["REGION".to_string()]
        );
        assert!(target_names_missing_from_env("https://shop.example", &s).is_empty());
    }

    #[test]
    fn script_inputs_include_target_placeholders() {
        let s = script();
        let names = script_input_names("https://{{SHOP_HOST}}/{{DB_PASS}}", &s);
        assert!(names.contains("SHOP_HOST") && names.contains("DB_PASS"));
        assert!(names.contains("SHOP_URL"));
    }

    #[test]
    fn capability_detection() {
        let caps = serde_json::json!({"types": ["browser", "browser-script"]});
        assert!(caps_advertise_scripts(Some(&caps)));
        assert!(!caps_advertise_scripts(Some(
            &serde_json::json!({"types": ["browser"]})
        )));
        assert!(!caps_advertise_scripts(None));
    }

    #[test]
    fn script_config_detection() {
        let cfg = serde_json::json!({"runtime": "playwright-test", "script": script()});
        assert!(is_script_config(&cfg));
        assert_eq!(script_of(&cfg).unwrap().filename, "checkout.spec.ts");
        assert!(!is_script_config(&serde_json::json!({"steps": []})));
    }
}
