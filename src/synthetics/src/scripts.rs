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

//! Server rules of Playwright script checks that run after save: the enqueue gate, the
//! check again of the last editor's permission, and the save stamp.

use std::{collections::BTreeSet, sync::OnceLock};

use config::meta::{
    synthetics::Synthetic,
    synthetics_script::{self as script, ScriptRevision},
    synthetics_variables::normalize_variable_name,
};
use infra::table::{
    entity::synthetics_jobs::Model as JobModel, synthetics_agents, synthetics_environments,
    synthetics_jobs, synthetics_locations, synthetics_variables,
};

use crate::{alerting::BoxFuture, job_api::JobCaller};

/// "May this user create or edit a script check?" (design Q1). The server registers it,
/// because the permission engine is not a dependency of this crate.
pub type ScriptAuthorCheck = fn(org: &str, user: &str) -> BoxFuture<'static, bool>;

/// "May this user read each of these environments (by name)?" (design section 6, rule 7).
pub type ScriptSecretCheck =
    fn(org: &str, user: &str, environments: Vec<String>) -> BoxFuture<'static, Option<String>>;

static SCRIPT_AUTHOR_CHECK: OnceLock<ScriptAuthorCheck> = OnceLock::new();
static SCRIPT_SECRET_CHECK: OnceLock<ScriptSecretCheck> = OnceLock::new();

pub fn register_script_author_check(f: ScriptAuthorCheck) {
    let _ = SCRIPT_AUTHOR_CHECK.set(f);
}

pub fn register_script_secret_check(f: ScriptSecretCheck) {
    let _ = SCRIPT_SECRET_CHECK.set(f);
}

/// The Q1 permission of `user` in `org`. Fails closed on an enterprise build when nothing is
/// registered. An empty user (a check that was never stamped) is refused.
pub async fn script_author_allowed(org: &str, user: &str) -> bool {
    if user.is_empty() {
        return false;
    }
    match SCRIPT_AUTHOR_CHECK.get() {
        Some(f) => f(org, user).await,
        None => !cfg!(feature = "enterprise"),
    }
}

/// Why a script check must not be queued now, or `None` when it may.
///
/// Checks, in order: the server flag and the Cloud build, every location gate, and the
/// permission of the last editor. Each refusal is a run error, not a silent skip.
pub async fn enqueue_refusal(org: &str, locations: &[String], updated_by: &str) -> Option<String> {
    if cfg!(feature = "cloud") {
        return Some(script::ERR_CLOUD.to_string());
    }
    if !synthetics_jobs::scripts_available() {
        return Some(script::ERR_DISABLED.to_string());
    }
    for location in locations {
        if let Err(e) = synthetics_locations::script_gate(org, location).await {
            return Some(e);
        }
    }
    if !script_author_allowed(org, updated_by).await {
        return Some(script::ERR_EDITOR_LOST_PERMISSION.to_string());
    }
    None
}

/// Stamps `script_revision` on a script config from the signed-in user, and removes any value
/// a request body sent. A non-script config loses the field.
pub fn stamp_revision(config: &mut serde_json::Value, user: &str, now_us: i64) {
    let Some(obj) = config.as_object_mut() else {
        return;
    };
    obj.remove("script_revision");
    if obj.get("runtime").and_then(|v| v.as_str()) != Some(script::RUNTIME_PLAYWRIGHT_TEST) {
        return;
    }
    let sha = obj
        .get("script")
        .and_then(|s| s.get("source"))
        .and_then(|s| s.as_str())
        .map(script::source_sha256)
        .unwrap_or_default();
    let rev = ScriptRevision {
        updated_by: user.to_string(),
        updated_at: now_us,
        sha256: sha,
    };
    if let Ok(v) = serde_json::to_value(rev) {
        obj.insert("script_revision".to_string(), v);
    }
}

/// Save-time rules that need the server: the flag, the Cloud block, the mode lock and the
/// location gate. `stored_is_script` is `None` on create.
pub async fn check_save(
    org: &str,
    config: &serde_json::Value,
    locations: &[String],
    stored_is_script: Option<bool>,
) -> Result<(), String> {
    let is_script = script::is_script_config(config);
    if let Some(stored) = stored_is_script
        && stored != is_script
    {
        return Err(script::ERR_MODE_LOCKED.to_string());
    }
    if !is_script {
        return Ok(());
    }
    if cfg!(feature = "cloud") {
        return Err(script::ERR_CLOUD.to_string());
    }
    if !synthetics_jobs::scripts_available() {
        return Err(script::ERR_DISABLED.to_string());
    }
    for location in locations {
        synthetics_locations::script_gate(org, location).await?;
    }
    Ok(())
}

/// A secret that reaches a script, and the environment that holds it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScriptSecret {
    pub name: String,
    pub environment: String,
    pub is_global: bool,
}

/// The shared secrets that reach the script of `check`: names in `script.env` or in a target
/// placeholder, in the global environment or one the check runs in. Empty for a recorded check.
pub async fn script_secrets(check: &Synthetic) -> anyhow::Result<Vec<ScriptSecret>> {
    let Some(source) = script::script_of(&check.config) else {
        return Ok(Vec::new());
    };
    let names: Vec<String> = script::script_input_names(&check.target, &source)
        .into_iter()
        .collect();
    if names.is_empty() {
        return Ok(Vec::new());
    }
    let conn = infra::db::get_orm_client_ro().await;
    let rows = synthetics_variables::list_named(conn, &check.org_id, &names).await?;
    let envs = synthetics_environments::list(conn, &check.org_id).await?;
    let rows = rows
        .into_iter()
        .filter(|row| row.kind == synthetics_variables::KIND_SECRET)
        .map(|row| (row.name, row.env));
    let envs: Vec<(&str, &str, bool)> = envs
        .iter()
        .map(|e| (e.id.as_str(), e.name.as_str(), e.is_global))
        .collect();
    Ok(secrets_in_scope(rows, &envs, &check.environments))
}

/// The secrets a script check can read: global ones and those of its own environments. `rows`
/// are `(name, environment id)` and `envs` are `(id, name, is_global)`.
pub fn secrets_in_scope(
    rows: impl IntoIterator<Item = (String, String)>,
    envs: &[(&str, &str, bool)],
    check_envs: &[String],
) -> Vec<ScriptSecret> {
    let in_scope: BTreeSet<&str> = check_envs.iter().map(String::as_str).collect();
    rows.into_iter()
        .filter_map(|(name, env_id)| {
            let (id, env_name, is_global) = *envs.iter().find(|e| e.0 == env_id)?;
            (is_global || in_scope.contains(id)).then(|| ScriptSecret {
                name,
                environment: env_name.to_string(),
                is_global,
            })
        })
        .collect()
}

/// The name of a secret over 4 KiB that would reach the script of `check` (design section 9):
/// save refuses it, and resolve checks again for a value changed since.
pub async fn oversized_script_secret(check: &Synthetic) -> anyhow::Result<Option<String>> {
    let Some(source) = script::script_of(&check.config) else {
        return Ok(None);
    };
    let names: BTreeSet<String> = script::script_input_names(&check.target, &source)
        .into_iter()
        .collect();
    if names.is_empty() {
        return Ok(None);
    }
    let mut sizes: Vec<(String, usize)> = check
        .variables
        .iter()
        .filter(|v| v.secure && names.contains(&v.name))
        .map(|v| (v.name.clone(), v.value.len()))
        .collect();
    let conn = infra::db::get_orm_client_ro().await;
    let names: Vec<String> = names.into_iter().collect();
    let rows: Vec<_> = synthetics_variables::list_named(conn, &check.org_id, &names)
        .await?
        .into_iter()
        .filter(|row| row.kind == synthetics_variables::KIND_SECRET && !row.value.is_empty())
        .collect();
    if !rows.is_empty() {
        let envs = synthetics_environments::list(conn, &check.org_id).await?;
        let envs: Vec<(&str, &str, bool)> = envs
            .iter()
            .map(|e| (e.id.as_str(), e.name.as_str(), e.is_global))
            .collect();
        let dek = crate::service::crypto::synthetics_dek(&check.org_id).await?;
        for row in &rows {
            let pair = [(row.name.clone(), row.env.clone())];
            if secrets_in_scope(pair, &envs, &check.environments).is_empty() {
                continue;
            }
            let value = crate::service::crypto::decrypt_secret(&dek, &row.value)?;
            sizes.push((row.name.clone(), value.len()));
        }
    }
    Ok(first_oversized(sizes))
}

/// The first name whose value is over the 4 KiB a script may receive.
pub fn first_oversized(sizes: impl IntoIterator<Item = (String, usize)>) -> Option<String> {
    sizes
        .into_iter()
        .find(|(_, len)| *len > script::MAX_SCRIPT_SECRET_BYTES)
        .map(|(name, _)| name)
}

/// Why resolve must not deliver these script secrets: `rows` are the rows the values came from,
/// so the GET check covers exactly the environments that supplied a delivered secret.
pub async fn delivered_secret_refusal(
    org: &str,
    user: &str,
    rows: &[synthetics_variables::SyntheticsVariableRecord],
    delivered: &std::collections::HashMap<String, String>,
    job_env: Option<&str>,
) -> anyhow::Result<Option<String>> {
    let global = synthetics_environments::global_environment_id(org);
    let env_ids = delivered_secret_envs(rows, delivered, &global, job_env);
    if env_ids.is_empty() {
        return Ok(None);
    }
    let conn = infra::db::get_orm_client_ro().await;
    let envs = synthetics_environments::list(conn, org).await?;
    let mut names = Vec::with_capacity(env_ids.len());
    for id in &env_ids {
        match envs.iter().find(|e| &e.id == id) {
            Some(env) if env.is_global => {}
            Some(env) => names.push(env.name.clone()),
            None => {
                return Ok(Some(format!(
                    "script: the environment of a secret is gone ({id})"
                )));
            }
        }
    }
    if names.is_empty() {
        return Ok(None);
    }
    let Some(f) = SCRIPT_SECRET_CHECK.get() else {
        return Ok(cfg!(feature = "enterprise").then(|| script::ERR_NO_PERMISSION.to_string()));
    };
    Ok(f(org, user, names).await.map(|denied| {
        format!("script: no read permission on environment '{denied}', which holds a secret")
    }))
}

/// Non-global environments that supplied a delivered secret. Only the job's environment can,
/// since resolve reads global and that one alone.
pub fn delivered_secret_envs(
    rows: &[synthetics_variables::SyntheticsVariableRecord],
    delivered: &std::collections::HashMap<String, String>,
    global: &str,
    job_env: Option<&str>,
) -> BTreeSet<String> {
    rows.iter()
        .filter(|row| row.kind == synthetics_variables::KIND_SECRET)
        .filter(|row| delivered.contains_key(&row.name))
        .filter(|row| job_env == Some(row.env.as_str()) && row.env != global)
        .map(|row| row.env.clone())
        .collect()
}

/// Why `user` may not expose the secrets of this script check, or `None`. Global reads are open,
/// as in the environment list; every other environment that holds one needs its GET.
pub async fn secret_access_refusal(
    check: &Synthetic,
    user: &str,
) -> anyhow::Result<Option<String>> {
    let secrets = script_secrets(check).await?;
    let environments: BTreeSet<String> = secrets
        .iter()
        .filter(|s| !s.is_global)
        .map(|s| s.environment.clone())
        .collect();
    if environments.is_empty() {
        return Ok(None);
    }
    let Some(f) = SCRIPT_SECRET_CHECK.get() else {
        return Ok(cfg!(feature = "enterprise").then(|| script::ERR_NO_PERMISSION.to_string()));
    };
    let Some(denied) = f(&check.org_id, user, environments.into_iter().collect()).await else {
        return Ok(None);
    };
    let names: Vec<&str> = secrets
        .iter()
        .filter(|s| s.environment == denied)
        .map(|s| s.name.as_str())
        .collect();
    Ok(Some(format!(
        "script: no read permission on environment '{denied}', which holds the secret {}",
        names.join(", ")
    )))
}

/// Why `caller` may not act on the script job `job` as `agent_id`, or `None` (design section 7,
/// rule 15). Every refusal is a 403 and leaves the lease as it is.
pub async fn holder_refusal(
    job: &JobModel,
    caller: &JobCaller,
    agent_id: Option<&str>,
    now_us: i64,
) -> Result<Option<&'static str>, infra::errors::Error> {
    let Some(agent_id) = agent_id.filter(|id| !id.is_empty()) else {
        return Ok(Some("a script job needs agent_id"));
    };
    let JobCaller::Probe {
        token_id: Some(token_id),
        ..
    } = caller
    else {
        return Ok(Some("a script job needs an agent token"));
    };
    if job.status != 1
        || job.claimed_by.as_deref() != Some(agent_id)
        || job.lease_expires_at.is_none_or(|t| t <= now_us)
    {
        return Ok(Some("the agent does not hold this job"));
    }
    let Some(agent) = synthetics_agents::get_cached(agent_id).await? else {
        return Ok(Some("the agent does not hold this job"));
    };
    if agent.org_id != job.org_id || agent.location_id != job.location {
        return Ok(Some("the agent is not at the location of this job"));
    }
    synthetics_agents::script_agent_refusal(&agent, token_id).await
}

/// Every script input name of the org (design section 6, rule 6).
pub async fn script_input_names_of_org(org: &str) -> anyhow::Result<BTreeSet<String>> {
    let conn = infra::db::get_orm_client_ro().await;
    Ok(infra::table::synthetics_checks::script_input_names(conn, org).await?)
}

/// Names compare as the store keeps them, so " SHOP_URL " is the input `SHOP_URL`.
pub fn touches_script_input(inputs: &BTreeSet<String>, names: &[&str]) -> bool {
    names
        .iter()
        .any(|name| inputs.contains(&normalize_variable_name(name)))
}

/// Why `user` may not write variables by these names, or `None`: a script input needs Q1
/// (design section 6, rule 6) on every path into the variable service.
pub async fn script_input_write_refusal<C: sea_orm::ConnectionTrait>(
    conn: &C,
    org: &str,
    names: &[&str],
    user: Option<&str>,
    automated: bool,
) -> anyhow::Result<Option<&'static str>> {
    let inputs = infra::table::synthetics_checks::script_input_names(conn, org).await?;
    if !touches_script_input(&inputs, names) {
        return Ok(None);
    }
    if automated {
        return Ok(Some(script::ERR_HUMAN_ONLY));
    }
    match user {
        Some(user) if script_author_allowed(org, user).await => Ok(None),
        _ => Ok(Some(script::ERR_NO_PERMISSION)),
    }
}

/// Deletes every artifact of a script check, after the check is gone.
pub async fn purge_artifacts(org: &str, check_id: &str) {
    let prefix = format!("synthetics/{org}/{check_id}/");
    match infra::storage::del_org_prefix_strict(org, &prefix).await {
        Ok(n) => tracing::info!(
            org,
            check_id,
            deleted = n,
            "[synthetics] script artifacts deleted"
        ),
        Err(e) => tracing::error!(org, check_id, "[synthetics] script artifact delete: {e}"),
    }
}

/// The artifact keys to delete: older than `retention_days` by the key's `Y/M/D`, then the
/// oldest until the check is under `cap_bytes` (design section 9). Keys sort by date then run.
pub fn artifacts_to_prune(
    mut objects: Vec<(String, u64)>,
    check_prefix: &str,
    today: chrono::NaiveDate,
    retention_days: i64,
    cap_bytes: u64,
) -> Vec<String> {
    let date_of = |key: &str| {
        let rest = &key[key.find(check_prefix)? + check_prefix.len()..];
        let mut parts = rest.splitn(4, '/');
        let (y, m, d) = (parts.next()?, parts.next()?, parts.next()?);
        chrono::NaiveDate::from_ymd_opt(y.parse().ok()?, m.parse().ok()?, d.parse().ok()?)
    };
    objects.sort_by(|a, b| a.0.cmp(&b.0));
    let cutoff = today - chrono::Duration::days(retention_days.max(1));
    let mut doomed = Vec::new();
    let mut kept = Vec::new();
    for (key, size) in objects {
        match date_of(&key) {
            Some(date) if date < cutoff => doomed.push(key),
            _ => kept.push((key, size)),
        }
    }
    let mut total: u64 = kept.iter().map(|(_, s)| *s).sum();
    for (key, size) in kept {
        if total <= cap_bytes {
            break;
        }
        total = total.saturating_sub(size);
        doomed.push(key);
    }
    doomed
}

/// One pass of artifact retention and the per-check cap over every script check.
pub async fn prune_artifacts_once() -> anyhow::Result<usize> {
    let cfg = config::get_config();
    let retention_days = cfg.synthetics.script_artifact_retention_days;
    let cap_bytes = cfg.synthetics.script_artifact_max_mb.max(1) as u64 * 1024 * 1024;
    let today = chrono::Utc::now().date_naive();
    let checks =
        infra::table::synthetics_checks::list_script_checks(infra::db::get_orm_client_ro().await)
            .await?;
    let mut deleted = 0;
    for (org, id, _) in checks {
        let prefix = format!("synthetics/{org}/{id}/");
        let mut accounts = vec![""];
        if infra::storage::has_account(&org) {
            accounts.push(org.as_str());
        }
        for account in accounts {
            let objects = infra::storage::list_with_size(account, &prefix).await?;
            let doomed = artifacts_to_prune(objects, &prefix, today, retention_days, cap_bytes);
            if doomed.is_empty() {
                continue;
            }
            deleted += doomed.len();
            infra::storage::del(doomed.iter().map(|k| (account, k.as_str())).collect()).await?;
        }
    }
    Ok(deleted)
}

/// Runs retention every six hours on a scheduler node.
pub async fn run_artifact_pruner() {
    let mut tick = tokio::time::interval(std::time::Duration::from_secs(6 * 3600));
    loop {
        tick.tick().await;
        match prune_artifacts_once().await {
            Ok(0) => {}
            Ok(n) => tracing::info!(deleted = n, "[synthetics] script artifacts pruned"),
            Err(e) => tracing::error!("[synthetics] script artifact retention: {e}"),
        }
    }
}

/// Logged once at startup: how many enabled script checks will run when the flag is on.
pub async fn log_enabled_script_checks() {
    let conn = infra::db::get_orm_client_ro().await;
    match infra::table::synthetics_checks::count_enabled_script_checks(conn).await {
        Ok(0) => {}
        Ok(n) => tracing::warn!(
            enabled_script_checks = n,
            scripts_enabled = synthetics_jobs::scripts_available(),
            "[synthetics] {n} enabled Playwright script checks exist; with \
             ZO_SYNTHETICS_SCRIPTS_ENABLED on they run on their schedule"
        ),
        Err(e) => tracing::error!("[synthetics] count script checks: {e}"),
    }
    #[cfg(feature = "cloud")]
    if config::get_config().synthetics.scripts_enabled {
        tracing::warn!(
            "[synthetics] ZO_SYNTHETICS_SCRIPTS_ENABLED is ignored on OpenObserve Cloud"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // AC 33 / 41 / 49 / 60: a script sees global secrets and its own environments' only.
    #[test]
    fn secrets_follow_the_check_environments() {
        let envs = [
            ("g", "global", true),
            ("e1", "prod", false),
            ("e2", "stage", false),
        ];
        let rows = vec![
            ("A".to_string(), "g".to_string()),
            ("B".to_string(), "e1".to_string()),
            ("C".to_string(), "e2".to_string()),
            ("D".to_string(), "gone".to_string()),
        ];
        let got = secrets_in_scope(rows, &envs, &["e1".to_string()]);
        let names: Vec<_> = got
            .iter()
            .map(|s| (s.name.as_str(), s.environment.as_str(), s.is_global))
            .collect();
        assert_eq!(names, vec![("A", "global", true), ("B", "prod", false)]);
    }

    // AC 88: retention by the key date first, then the oldest runs until under the cap.
    #[test]
    fn pruning_drops_expired_then_oldest_over_cap() {
        let p = "synthetics/o/c1/";
        let today = chrono::NaiveDate::from_ymd_opt(2026, 12, 20).unwrap();
        let objects = vec![
            (format!("{p}2026/12/19/r3/root/a.png"), 40),
            (format!("{p}2026/11/01/r1/root/a.png"), 10),
            (format!("{p}2026/12/18/r2/root/a.png"), 50),
            (format!("{p}2026/12/18/r2/root/trace.zip"), 30),
            ("synthetics/o/c1/garbage".to_string(), 5),
        ];
        let doomed = artifacts_to_prune(objects.clone(), p, today, 14, 1 << 20);
        assert_eq!(doomed, vec![format!("{p}2026/11/01/r1/root/a.png")]);
        let doomed = artifacts_to_prune(objects, p, today, 14, 60);
        assert_eq!(
            doomed,
            vec![
                format!("{p}2026/11/01/r1/root/a.png"),
                format!("{p}2026/12/18/r2/root/a.png"),
                format!("{p}2026/12/18/r2/root/trace.zip"),
            ]
        );
    }

    // AC 75: a request body cannot set `script_revision`; the server stamps it.
    #[test]
    fn stamp_overwrites_a_body_value() {
        let mut cfg = serde_json::json!({
            "runtime": "playwright-test",
            "script": {"filename": "a.spec.ts", "source": "x"},
            "script_revision": {"updated_by": "evil@x", "updated_at": 1, "sha256": "00"}
        });
        stamp_revision(&mut cfg, "alice@x", 42);
        let rev = &cfg["script_revision"];
        assert_eq!(rev["updated_by"], "alice@x");
        assert_eq!(rev["updated_at"], 42);
        assert_eq!(rev["sha256"], script::source_sha256("x"));
        let mut recorded = serde_json::json!({"steps": [], "script_revision": {"updated_by": "e"}});
        stamp_revision(&mut recorded, "alice@x", 1);
        assert!(recorded.get("script_revision").is_none());
    }

    // AC 62: the mode cannot change after save.
    #[tokio::test]
    async fn mode_is_locked_after_save() {
        let script_cfg = serde_json::json!({"runtime": "playwright-test"});
        let steps_cfg = serde_json::json!({"steps": []});
        assert_eq!(
            check_save("o", &script_cfg, &[], Some(false))
                .await
                .unwrap_err(),
            script::ERR_MODE_LOCKED
        );
        assert_eq!(
            check_save("o", &steps_cfg, &[], Some(true))
                .await
                .unwrap_err(),
            script::ERR_MODE_LOCKED
        );
        assert!(check_save("o", &steps_cfg, &[], Some(false)).await.is_ok());
    }

    // AC 29: with the flag off, a script save is refused.
    #[tokio::test]
    async fn flag_off_refuses_a_script_save() {
        if synthetics_jobs::scripts_available() {
            return;
        }
        let script_cfg = serde_json::json!({"runtime": "playwright-test"});
        let err = check_save("o", &script_cfg, &[], None).await.unwrap_err();
        assert!(err == script::ERR_DISABLED || err == script::ERR_CLOUD);
    }

    #[tokio::test]
    async fn an_unstamped_editor_is_refused() {
        assert!(!script_author_allowed("o", "").await);
    }

    // The GET check covers the job environment's secret rows that resolve delivered, not the
    // check's current environment list.
    #[test]
    fn delivered_secrets_name_their_environment() {
        let row =
            |name: &str, env: &str, kind: &str| synthetics_variables::SyntheticsVariableRecord {
                id: format!("{name}-{env}"),
                org_id: "o".into(),
                env: env.into(),
                name: name.into(),
                value: "enc".into(),
                kind: kind.into(),
                description: String::new(),
                example: String::new(),
                tags: Vec::new(),
                owner: None,
                created_at: 0,
                updated_at: 0,
            };
        let rows = vec![
            row("PASS", "prod", synthetics_variables::KIND_SECRET),
            row("PASS", "g", synthetics_variables::KIND_SECRET),
            row("URL", "prod", "variable"),
            row("OTHER", "prod", synthetics_variables::KIND_SECRET),
            row("PASS", "stage", synthetics_variables::KIND_SECRET),
        ];
        let delivered = std::collections::HashMap::from([
            ("PASS".to_string(), "v".to_string()),
            ("URL".to_string(), "u".to_string()),
        ]);
        let envs = delivered_secret_envs(&rows, &delivered, "g", Some("prod"));
        assert_eq!(envs, BTreeSet::from(["prod".to_string()]));
        assert!(delivered_secret_envs(&rows, &delivered, "g", None).is_empty());
        assert!(
            delivered_secret_envs(&rows, &std::collections::HashMap::new(), "g", Some("prod"))
                .is_empty()
        );
    }

    // AC 85: save refuses a secret over 4 KiB that reaches the script; 4 KiB itself passes.
    #[test]
    fn save_finds_a_secret_over_4_kib() {
        let max = script::MAX_SCRIPT_SECRET_BYTES;
        let ok = vec![("A".to_string(), max), ("B".to_string(), 1)];
        assert_eq!(first_oversized(ok), None);
        let over = vec![("A".to_string(), max), ("BIG".to_string(), max + 1)];
        assert_eq!(first_oversized(over).as_deref(), Some("BIG"));
    }

    // Design section 6, rule 6: a padded name is the input it is stored as, on every write path.
    #[tokio::test]
    async fn a_padded_name_is_still_a_script_input() {
        use sea_orm::ConnectionTrait;

        let inputs = BTreeSet::from(["SHOP_URL".to_string()]);
        assert!(touches_script_input(&inputs, &[" SHOP_URL "]));
        assert!(!touches_script_input(&inputs, &["OTHER"]));

        let db = crate::service::composition::tests::db_with_synthetics_defaults().await;
        db.execute_unprepared(
            r#"INSERT INTO synthetics (id, org_id, folder_id, name, synthetics_type, target, tags,
                config, frequency, locations, destinations, settings, created_at, updated_at)
               VALUES ('c1', 'o', 'f', 'c', 'browser', 'https://shop.test', '[]',
                '{"runtime":"playwright-test","script":{"filename":"a.spec.ts","source":"x","env":["SHOP_URL"]}}',
                '{}', '[]', '[]', '{}', 0, 0)"#,
        )
        .await
        .unwrap();
        let refusal = |names: &'static [&'static str], user: Option<&'static str>| {
            let db = &db;
            async move {
                script_input_write_refusal(db, "o", names, user, false)
                    .await
                    .unwrap()
            }
        };
        assert_eq!(
            refusal(&[" SHOP_URL "], None).await,
            Some(script::ERR_NO_PERMISSION)
        );
        assert_eq!(
            refusal(&[" SHOP_URL "], Some("")).await,
            Some(script::ERR_NO_PERMISSION)
        );
        assert_eq!(refusal(&["OTHER"], None).await, None);
        // An MCP or assistant caller is refused before Q1 is even asked.
        let automated = script_input_write_refusal(&db, "o", &["SHOP_URL"], Some("a@x"), true)
            .await
            .unwrap();
        assert_eq!(automated, Some(script::ERR_HUMAN_ONLY));
    }
}
