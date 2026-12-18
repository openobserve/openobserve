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

pub mod deferred;
mod migrations;

use std::{
    cmp::Ordering,
    time::{Duration, Instant},
};

use config::{
    DEFAULT_ORG,
    meta::{folder::DEFAULT_FOLDER, user::UserRole},
};
use db;
use hashbrown::HashSet;
use infra::dist_lock;
#[cfg(feature = "cloud")]
use o2_enterprise::enterprise::cloud::is_ofga_migrations_done;
use o2_enterprise::enterprise::{
    common::config::get_config as get_o2_config,
    super_cluster::kv::ofga::{get_model, set_model},
};
use o2_openfga::{
    authorizer::authz::{
        add_tuple_for_pipeline, get_add_user_to_org_tuples, get_org_creation_tuples,
        get_ownership_all_org_tuple, get_ownership_tuple, get_parent_tuple, update_tuples,
    },
    meta::mapping::{
        LOGS_INSIGHTS_KEY, LOGS_PATTERN_KEY, NON_OWNING_ORG, OFGA_MODELS, OFGAModel,
        RESULT_LOGS_CACHE_KEY, SELF_PARENT_FOLDER_TYPES,
    },
};

use crate::common::infra::config::{ORG_USERS, ORGANIZATIONS, USERS};

/// Waits before each retry of the folder types a default folder sweep left failed.
const DEFAULT_FOLDER_SWEEP_RETRY_DELAYS: [Duration; 3] = [
    Duration::from_secs(60),
    Duration::from_secs(5 * 60),
    Duration::from_secs(15 * 60),
];

/// Which back-fills the jump from one model version to another still owes.
#[derive(Default)]
struct PendingMigrations {
    pipeline: bool,
    cipher_keys: bool,
    alert_folders: bool,
    ratelimit: bool,
    service_accounts: bool,
    ai_chat_permissions: bool,
    re_pattern_permission: bool,
    license_permission: bool,
    sourcemap_permission: bool,
    logs_pattern_insights: bool,
    service_streams: bool,
    ai_toolsets: bool,
    ai_memory: bool,
    report_folders: bool,
    incidents: bool,
    model_pricing: bool,
    anomaly_detection: bool,
    online_eval: bool,
    billing_group: bool,
    workflows: bool,
    synthetics: bool,
    stream_names: bool,
    oncall: bool,
    annotation_queues_datasets: bool,
    llm_workbench: bool,
    workflow_folders: bool,
    synthetic_environments: bool,
    prompts: bool,
    prompt_folders: bool,
    query_history: bool,
    downtimes: bool,
    ai_chat_shares: bool,
    fleet: bool,
    ownership_repair: bool,
    report_parent_repair: bool,
    public_dashboards: bool,
    incident_integrations: bool,
    missing_ownership: bool,
    profiles: bool,
}

impl PendingMigrations {
    /// Every flag `all_org_ownership_keys` reads, so the repair re-writes each `_all_` key.
    fn every_ownership_back_fill() -> Self {
        Self {
            cipher_keys: true,
            ratelimit: true,
            service_accounts: true,
            ai_chat_permissions: true,
            re_pattern_permission: true,
            license_permission: true,
            sourcemap_permission: true,
            service_streams: true,
            logs_pattern_insights: true,
            ai_toolsets: true,
            ai_memory: true,
            incidents: true,
            model_pricing: true,
            online_eval: true,
            llm_workbench: true,
            billing_group: true,
            synthetics: true,
            workflows: true,
            oncall: true,
            annotation_queues_datasets: true,
            workflow_folders: true,
            synthetic_environments: true,
            prompts: true,
            prompt_folders: true,
            query_history: true,
            downtimes: true,
            ai_chat_shares: true,
            fleet: true,
            missing_ownership: true,
            public_dashboards: true,
            profiles: true,
            incident_integrations: true,
            ..Default::default()
        }
    }

    // The rejected 0.0.59 batch carried these for installs from before 0.0.30; sweeps ran apart.
    fn writes_pipeline_tuples(&self) -> bool {
        self.pipeline || self.ownership_repair
    }

    fn writes_alert_folder_tuples(&self) -> bool {
        self.alert_folders || self.ownership_repair
    }

    fn writes_report_folder_tuples(&self) -> bool {
        self.report_folders || self.ownership_repair
    }
}

pub async fn init() -> Result<(), anyhow::Error> {
    use o2_openfga::get_all_init_tuples;

    // this is not supposed to be processed by every node
    // only one region (in super cluster) and only one node (in that region)
    // should move forward with this. This is because, openfga db is supposed
    // to be shared across all regions. Hence, since the db is common for all,
    // we don't need all node to do same changes again and again to the same db.

    let mut init_tuples = vec![];

    let existing_meta: Option<o2_openfga::meta::mapping::OFGAModel> =
        db::ofga::get_ofga_model().await.ok().flatten();

    let meta = o2_openfga::model::read_ofga_model().await;
    get_all_init_tuples(&mut init_tuples).await;
    if let Some(existing_model) = &existing_meta
        && meta.version == existing_model.version
    {
        log::info!("[OFGA:Local] model already exists & no changes required");
        sweep_environment_grants(&meta.version, &existing_model.store_id);
        sweep_default_folders();
        if !init_tuples.is_empty() {
            match update_tuples(init_tuples, vec![]).await {
                Ok(_) => {
                    log::info!("[OFGA:Local] Data migrated to openfga");
                }
                Err(e) => {
                    log::error!(
                        "Error writing init ofga tuples to the openfga during migration: {e}"
                    );
                }
            }
        }
        return Ok(());
    }

    // 1. create a cluster lock
    let locker = dist_lock::lock("/ofga/model/", 0)
        .await
        .expect("Failed to acquire lock for openFGA");

    // check again, if ofga model is already updated by other node
    let mut existing_meta = match db::ofga::get_ofga_model().await {
        Ok(meta) => meta,
        // Falling back to the first read keeps a transient error from looking like a fresh install.
        Err(e) => {
            log::warn!("[OFGA] Error getting OFGA model from local: {e}");
            existing_meta
        }
    };
    // A failed first read must not skip the upgrade migrations of a model the reread found.
    let mut migrate_native_objects = existing_meta.is_none();
    if get_o2_config().super_cluster.enabled {
        // Compare super cluster model and local meta model
        let meta_in_super = match get_model().await {
            Ok(meta) => meta,
            Err(e) => {
                log::error!("[OFGA:SuperCluster] Error getting OFGA model from super cluster: {e}");
                dist_lock::unlock(&locker)
                    .await
                    .expect("Failed to release lock");
                return Err(e.into());
            }
        };
        match (meta_in_super, &existing_meta) {
            // Do not set model to super cluster here, we are doing that anyway after saving the
            // model in the local. This is to set the latest model version and store id
            // on super cluster only after the local save is done (the ofga table is
            // already updated)
            (Some(model), None) => {
                // set to local
                log::info!(
                    "[OFGA:SuperCluster] local model is empty, got model from super cluster with version: {}",
                    model.version
                );
                existing_meta = Some(model.clone());
                migrate_native_objects = false;
                if let Err(e) = db::ofga::set_ofga_model_to_db(model).await {
                    log::error!("[OFGA] Error setting OFGA model to local db: {e}");
                    dist_lock::unlock(&locker)
                        .await
                        .expect("Failed to release lock");
                    return Err(e);
                }
            }
            (Some(model), Some(existing_model))
                if model.version.cmp(&existing_model.version) == Ordering::Greater =>
            {
                log::info!(
                    "[OFGA:SuperCluster] model version changed: {} -> {}, needs to update local",
                    existing_model.version,
                    model.version
                );
                // update version in local
                existing_meta = Some(model.clone());
                migrate_native_objects = false;
                if let Err(e) = db::ofga::set_ofga_model_to_db(model).await {
                    log::error!("[OFGA] Error setting OFGA model to local db: {e}");
                    dist_lock::unlock(&locker)
                        .await
                        .expect("Failed to release lock");
                    return Err(e);
                }
            }
            _ => {}
        }
    }

    let existing_model_version = existing_meta
        .as_ref()
        .map(|existing_meta_model| existing_meta_model.version.clone());
    // Taken before the new model replaces it: deletes validate against a model with these types.
    let retired_store_model = existing_meta
        .as_ref()
        .filter(|existing| holds_retired_secret_store_types(&existing.version))
        .map(|existing| (existing.store_id.clone(), existing.model_id.clone()));
    // The version is saved only after cleanup, so a failed sweep is retried on the next start.
    if let Some((store_id, model_id)) = &retired_store_model
        && let Err(e) = delete_retired_secret_store_tuples(store_id, model_id).await
    {
        dist_lock::unlock(&locker)
            .await
            .expect("Failed to release lock");
        return Err(e);
    }

    // Environment grants move from name to id before 0.0.76 is saved, so a failed move denies
    // nobody for good: the next start sees the old version and retries.
    if let Some(existing) = existing_meta.as_ref()
        && moves_environment_grants(&existing.version, &db::ofga::embedded_model_version().await)
        && let Err(e) = move_environment_grants(&existing.store_id).await
    {
        dist_lock::unlock(&locker)
            .await
            .expect("Failed to release lock");
        return Err(e);
    }

    match db::ofga::set_ofga_model(existing_meta).await {
        Ok((store_id, latest_model_version, matched)) => {
            if store_id.is_empty() {
                log::error!("[OFGA:Local] OFGA store id is empty");
            }
            o2_openfga::config::OFGA_STORE_ID.insert("store_id".to_owned(), store_id.clone());
            sweep_default_folders();

            if get_o2_config().super_cluster.enabled {
                // Set the model version in the super cluster, only version and store_id is
                // important
                if let Err(e) = set_model(Some(OFGAModel {
                    version: latest_model_version.clone(),
                    store_id,
                    model_id: "".to_string(),
                    model: None,
                }))
                .await
                {
                    log::error!(
                        "[OFGA:SuperCluster] Error setting OFGA model to super cluster: {e}"
                    );
                    dist_lock::unlock(&locker)
                        .await
                        .expect("Failed to release lock");
                    return Err(e.into());
                }
            }

            if matched {
                sweep_environment_grants(&latest_model_version, "");
                // No further openfga init required, as the meta table version was already updated
                // by some other node. Hence simply unlock and return from here.
                dist_lock::unlock(&locker)
                    .await
                    .expect("Failed to release lock");
                return Ok(());
            }

            #[cfg(feature = "cloud")]
            if !is_ofga_migrations_done().await.unwrap() {
                log::info!("[OFGA:Local] OFGA migrations are not done yet");
                // release lock
                dist_lock::unlock(&locker)
                    .await
                    .expect("Failed to release lock");
                return Ok(());
            }

            let pending = match &existing_model_version {
                Some(existing) => {
                    log::info!(
                        "[OFGA:Local] model version changed: {existing} -> {latest_model_version}"
                    );
                    pending_migrations(&latest_model_version, existing)
                }
                None => PendingMigrations::default(),
            };

            let mut tuples = vec![];
            let r = ORGANIZATIONS.read().await;
            let mut orgs = HashSet::new();
            for org_name in r.keys() {
                orgs.insert(org_name.to_owned());
            }
            log::info!("[OFGA:Local] Migrating native objects");
            if migrate_native_objects {
                for org_name in orgs.iter() {
                    get_org_creation_tuples(
                        org_name,
                        &mut tuples,
                        OFGA_MODELS
                            .values()
                            .map(|fga_entity| fga_entity.key)
                            .collect(),
                        NON_OWNING_ORG.to_vec(),
                    )
                    .await;
                }
                // No Data Ingested hence STREAM_SCHEMAS is empty , so we need to create at
                // least default org
                if tuples.is_empty() {
                    get_org_creation_tuples(
                        DEFAULT_ORG,
                        &mut tuples,
                        OFGA_MODELS
                            .values()
                            .map(|fga_entity| fga_entity.key)
                            .collect(),
                        NON_OWNING_ORG.to_vec(),
                    )
                    .await;
                }

                for user_key_val in ORG_USERS.iter() {
                    let org_user = user_key_val.value();
                    let user = USERS.get(org_user.email.as_str()).unwrap();
                    if user.user_type.is_external() {
                        continue;
                    } else {
                        let role = if user.is_root {
                            UserRole::Admin.to_string()
                        } else {
                            org_user.role.to_string()
                        };
                        get_add_user_to_org_tuples(
                            &org_user.org_id,
                            &org_user.email,
                            &role,
                            &mut tuples,
                        );
                    }
                }
            } else {
                log::info!("[OFGA:Local] Migrating index streams");
                let all_org_keys = all_org_ownership_keys(&pending);
                for org_name in orgs.iter() {
                    for key in &all_org_keys {
                        get_ownership_all_org_tuple(org_name, key, &mut tuples);
                    }
                    if pending.writes_pipeline_tuples() {
                        get_ownership_all_org_tuple(org_name, "pipelines", &mut tuples);
                        match infra::pipeline::list_by_org(org_name).await {
                            Ok(pipelines) => {
                                for pipeline in pipelines {
                                    add_tuple_for_pipeline(org_name, &pipeline.id, &mut tuples);
                                }
                            }
                            Err(e) => {
                                log::error!(
                                    "Failed to migrate RBAC for org {org_name} pipelines: {e}"
                                );
                            }
                        }
                    }
                    if pending.writes_alert_folder_tuples() {
                        get_ownership_all_org_tuple(org_name, "alert_folders", &mut tuples);
                        get_ownership_tuple(org_name, "alert_folders", DEFAULT_FOLDER, &mut tuples);
                    }
                    if pending.writes_report_folder_tuples() {
                        get_ownership_all_org_tuple(org_name, "report_folders", &mut tuples);
                        get_ownership_tuple(
                            org_name,
                            "report_folders",
                            DEFAULT_FOLDER,
                            &mut tuples,
                        );
                    }
                    if pending.profiles {
                        get_parent_tuple(
                            org_name,
                            &format!("_all_{org_name}"),
                            "stream",
                            &format!("profiles:_all_{org_name}"),
                            &mut tuples,
                        );
                    }
                }
                run_folder_and_data_migrations(&pending).await;
            }

            // Check if there are init ofga tuples that needs to be added now
            for tuple in init_tuples {
                tuples.push(tuple);
            }

            if tuples.is_empty() {
                log::info!("[OFGA:Local] No orgs to update to the openfga");
            } else {
                log::debug!("[OFGA:Local] tuples not empty: {tuples:#?}");
                match update_tuples(tuples, vec![]).await {
                    Ok(_) => {
                        log::info!("[OFGA:Local] Data migrated to openfga");
                    }
                    Err(e) => {
                        log::error!(
                            "Error updating orgs & users to the openfga during migration: {e}"
                        );
                    }
                }
            }
        }
        Err(e) => {
            log::error!("Error setting OFGA model: {e}");
        }
    }
    // release lock
    dist_lock::unlock(&locker)
        .await
        .expect("Failed to release lock");

    Ok(())
}

/// Database sweeps a pending back-fill needs beyond its ownership tuples.
///
/// Kept out of `init` so that function stays within the cognitive-complexity limit.
async fn run_folder_and_data_migrations(pending: &PendingMigrations) {
    if pending.alert_folders {
        match migrations::migrate_alert_folders().await {
            Ok(_) => {
                log::info!("[OFGA:Local] Alert folders migrated to openfga");
            }
            Err(e) => {
                log::error!("[OFGA:Local] Error migrating alert folders to openfga: {e}");
            }
        }
    }
    if pending.workflow_folders {
        match migrations::migrate_workflow_folders().await {
            Ok(_) => {
                log::info!("[OFGA:Local] Workflow folders migrated to openfga");
            }
            Err(e) => {
                log::error!("[OFGA:Local] Error migrating workflow folders to openfga: {e}");
            }
        }
    }
    if pending.prompt_folders {
        match migrations::migrate_prompt_folders().await {
            Ok(_) => {
                log::info!("[OFGA:Local] Prompt folders migrated to openfga");
            }
            Err(e) => {
                log::error!("[OFGA:Local] Error migrating prompt folders to openfga: {e}");
            }
        }
    }
    if pending.report_folders {
        match migrations::migrate_report_folders().await {
            Ok(_) => {
                log::info!("[OFGA:Local] Report folders migrated to openfga");
            }
            Err(e) => {
                log::error!("[OFGA:Local] Error migrating report folders to openfga: {e}");
            }
        }
    }
    if pending.report_parent_repair {
        match migrations::repair_report_parents().await {
            Ok(_) => {
                log::info!("[OFGA:Local] Report parent folders repaired in openfga");
            }
            Err(e) => {
                log::error!("[OFGA:Local] Error repairing report parent folders in openfga: {e}");
            }
        }
    }
    if pending.anomaly_detection {
        match migrations::migrate_anomaly_detection().await {
            Ok(_) => {
                log::info!("[OFGA:Local] Anomaly detection migrated to openfga");
            }
            Err(e) => {
                log::error!("[OFGA:Local] Error migrating anomaly detection to openfga: {e}");
            }
        }
    }
    if pending.stream_names {
        match migrations::migrate_stream_names().await {
            Ok(_) => {
                log::info!("[OFGA:Local] Stream names migrated to openfga");
            }
            Err(e) => {
                log::error!("[OFGA:Local] Error migrating stream names to openfga: {e}");
            }
        }
    }
}

/// The `_all_` org keys a pending back-fill needs; the ownership repair asks for every one.
///
/// Data rather than control flow. The three that also need a per-object tuple or
/// a database sweep — pipelines, alert folders, report folders — stay as explicit
/// branches at the call site.
fn all_org_ownership_keys(pending: &PendingMigrations) -> Vec<&'static str> {
    if pending.ownership_repair {
        let mut keys = all_org_ownership_keys(&PendingMigrations::every_ownership_back_fill());
        keys.extend(["pipelines", "alert_folders", "report_folders"]);
        return keys;
    }
    let mut keys = vec![];
    if pending.cipher_keys {
        keys.push("cipher_keys");
    }
    if pending.ratelimit {
        keys.push("ratelimit");
    }
    if pending.service_accounts {
        keys.push("service_accounts");
    }
    if pending.ai_chat_permissions {
        keys.push("ai");
    }
    if pending.re_pattern_permission {
        keys.push("re_patterns");
    }
    if pending.license_permission {
        keys.push("license");
    }
    if pending.sourcemap_permission {
        keys.push("sourcemaps");
    }
    if pending.service_streams {
        keys.push("service_streams");
    }
    if pending.logs_pattern_insights {
        keys.extend([LOGS_INSIGHTS_KEY, LOGS_PATTERN_KEY, RESULT_LOGS_CACHE_KEY]);
    }
    if pending.ai_toolsets {
        keys.push("ai_toolsets");
    }
    if pending.ai_memory {
        keys.push("ai_memory");
    }
    if pending.incidents {
        keys.push("incidents");
    }
    if pending.model_pricing {
        keys.push("model_pricing");
    }
    if pending.online_eval {
        keys.extend(["providers", "score_configs", "scorers", "eval_jobs"]);
    }
    if pending.llm_workbench {
        // Playground shipped at 0.0.43, after this gate; the 0.0.58 back-fill covers it.
        keys.extend([
            "playground",
            "annotation_queues",
            "datasets",
            "experiments",
            "remote_tasks",
        ]);
    }
    if pending.billing_group {
        keys.push("billing_group");
    }
    if pending.synthetics {
        keys.extend(["synthetic_folder", "synthetics"]);
    }
    if pending.workflows {
        keys.push("workflows");
    }
    // Without the org-ownership tuple, `viewer from owningOrg` and `allowed_user
    // from owningOrg` resolve to nothing, so every non-admin in an existing org
    // would still be denied on-call — the defect this model version fixes.
    if pending.oncall {
        keys.extend(["oncall", "oncall_responses"]);
    }
    if pending.annotation_queues_datasets {
        keys.extend(["annotation_queues", "datasets"]);
    }
    if pending.workflow_folders {
        keys.push("workflow_folder");
    }
    if pending.synthetic_environments {
        keys.push("synthetic_environment");
    }
    if pending.prompts {
        keys.extend(["prompts", "prompt_labels"]);
    }
    if pending.prompt_folders {
        keys.push("prompt_folders");
    }
    // Members reach their own query history via owningOrg, which needs this tuple.
    if pending.query_history {
        keys.push("query_history");
    }
    if pending.downtimes {
        keys.extend(["downtime_folders", "downtimes"]);
    }
    if pending.ai_chat_shares {
        keys.push("ai_chat_shares");
    }
    if pending.fleet {
        keys.extend(["fleets", "fleet_configs", "fleet_management"]);
    }
    if pending.missing_ownership {
        keys.extend([
            "db_monitoring",
            "search_inspector",
            "status_page",
            "mcp",
            "playground",
            "model_pricing",
            LOGS_INSIGHTS_KEY,
            LOGS_PATTERN_KEY,
            RESULT_LOGS_CACHE_KEY,
            "alert_calibration",
            "slack",
        ]);
    }
    if pending.public_dashboards {
        keys.push("public_dashboards");
    }
    if pending.profiles {
        keys.push("profiles");
    }
    if pending.incident_integrations {
        keys.push("incident_integrations");
    }
    keys
}

/// Only models 0.0.71 to 0.0.73 defined the first secret store's tuple types, so only an upgrade
/// from them runs the sweep, once, before the new version is saved.
fn holds_retired_secret_store_types(existing: &str) -> bool {
    let at_least = |v| version_compare::compare_to(existing, v, version_compare::Cmp::Ge);
    let below = version_compare::compare_to(existing, "0.0.74", version_compare::Cmp::Lt);
    at_least("0.0.71").unwrap_or(false) && below.unwrap_or(false)
}

/// From 0.0.76 environment grants sit on `synthetic_environment:<id>`. A store older than 0.0.48
/// has no environment type, so it holds nothing to move.
fn moves_environment_grants(existing: &str, latest: &str) -> bool {
    let cmp = |a: &str, b, op| version_compare::compare_to(a, b, op).unwrap_or(false);
    cmp(latest, "0.0.76", version_compare::Cmp::Ge)
        && cmp(existing, "0.0.48", version_compare::Cmp::Ge)
        && cmp(existing, "0.0.76", version_compare::Cmp::Lt)
}

/// Best effort on every start once 0.0.76 is live: moves name grants the one-time move could not
/// see, such as an environment still replicating from another region, or one an older node made
/// during the rollout. Each start finds less to move, so a failure is only logged.
/// `store_id` is set when the caller has not registered the store yet; empty keeps the current one.
fn sweep_environment_grants(latest: &str, store_id: &str) {
    if !version_compare::compare_to(latest, "0.0.76", version_compare::Cmp::Ge).unwrap_or(false) {
        return;
    }
    if !store_id.is_empty() {
        o2_openfga::config::OFGA_STORE_ID.insert("store_id".to_owned(), store_id.to_owned());
    }
    tokio::spawn(async {
        if let Err(e) = migrations::migrate_synthetic_environment_ids().await {
            log::warn!("[OFGA:Local] synthetics environment grant sweep failed: {e}");
        }
    });
}

/// On every start: moves each org's default folders off the shared `{type}:default` names and
/// drops default links an older node left beside a new folder. Other nodes skip a running pass.
fn sweep_default_folders() {
    tokio::spawn(async {
        let gave_up = retry_default_folder_sweep(
            &DEFAULT_FOLDER_SWEEP_RETRY_DELAYS,
            sweep_default_folders_once,
        )
        .await;
        if !gave_up.is_empty() {
            log::error!(
                "[OFGA:Local] default folder sweep gave up on {gave_up:?}; the next start retries"
            );
        }
    });
}

/// Runs `attempt` on the pending folder types until none is left or `delays` run out; returns
/// the types still pending. A lock held before this node's first pass ends the loop.
async fn retry_default_folder_sweep<F, Fut>(
    delays: &[Duration],
    mut attempt: F,
) -> Vec<&'static str>
where
    F: FnMut(Vec<&'static str>, usize) -> Fut,
    Fut: Future<Output = Option<Vec<&'static str>>>,
{
    let mut pending = SELF_PARENT_FOLDER_TYPES.to_vec();
    let mut ran = false;
    let waits = std::iter::once(Duration::ZERO).chain(delays.iter().copied());
    for (number, wait) in (1..).zip(waits) {
        if number > 1 {
            log::info!(
                "[OFGA:Local] default folder sweep retries {pending:?} as attempt {number} in {wait:?}"
            );
        }
        tokio::time::sleep(wait).await;
        match attempt(pending.clone(), number).await {
            None if !ran => return vec![],
            // The holder may be retrying only its own failed types, so ours are still owed.
            None => {}
            Some(failed) if failed.is_empty() => return failed,
            Some(failed) => {
                ran = true;
                pending = failed;
            }
        }
    }
    pending
}

/// One pass over `folder_types` under the sweep lock; the types that failed, or `None` when
/// another node holds the lock.
async fn sweep_default_folders_once(
    folder_types: Vec<&'static str>,
    attempt: usize,
) -> Option<Vec<&'static str>> {
    let locker = match dist_lock::try_lock("/ofga/default_folders/").await {
        Ok(dist_lock::TryLock::Acquired(locker)) => locker,
        Ok(dist_lock::TryLock::Held) => {
            log::info!(
                "[OFGA:Local] default folder sweep attempt {attempt} skipped: another node holds the lock"
            );
            return None;
        }
        Err(e) => {
            log::error!(
                "[OFGA:Local] default folder sweep of {folder_types:?}, attempt {attempt}: lock failed: {e}"
            );
            return Some(folder_types);
        }
    };
    let failed = default_folder_pass(folder_types, attempt).await;
    if let Err(e) = dist_lock::unlock(&locker).await {
        log::warn!("[OFGA:Local] default folder sweep unlock failed: {e}");
    }
    Some(failed)
}

async fn default_folder_pass(folder_types: Vec<&'static str>, attempt: usize) -> Vec<&'static str> {
    let started = Instant::now();
    let orgs = match crate::organization::list_all_orgs(None).await {
        Ok(orgs) => orgs
            .into_iter()
            .map(|org| org.identifier)
            .collect::<Vec<_>>(),
        Err(e) => {
            log::error!(
                "[OFGA:Local] default folder sweep of {folder_types:?}, attempt {attempt}: listing orgs failed: {e}"
            );
            return folder_types;
        }
    };
    log::info!(
        "[OFGA:Local] default folder sweep attempt {attempt} started: {folder_types:?} over {} orgs",
        orgs.len()
    );
    let mut failed = Vec::new();
    for folder_type in folder_types {
        if !default_folder_type_pass(folder_type, &orgs, attempt).await {
            failed.push(folder_type);
        }
    }
    log::info!(
        "[OFGA:Local] default folder sweep attempt {attempt} done in {:.1?}, failed: {failed:?}",
        started.elapsed()
    );
    failed
}

/// Sweeps one folder type and logs its outcome; false when it failed.
async fn default_folder_type_pass(
    folder_type: &'static str,
    orgs: &[String],
    attempt: usize,
) -> bool {
    let started = Instant::now();
    let pass = o2_openfga::authorizer::authz::sweep_default_folders(&[folder_type], orgs)
        .await
        .and_then(|mut passes| {
            passes.pop().map_or_else(
                || Err(anyhow::anyhow!("the sweep returned no result")),
                |(_, pass)| pass,
            )
        });
    let elapsed = started.elapsed();
    match pass {
        Ok(changed) => {
            log::info!(
                "[OFGA:Local] default folder sweep of {folder_type}, attempt {attempt}: {changed} tuples changed in {elapsed:.1?}"
            );
            true
        }
        Err(e) => {
            log::error!(
                "[OFGA:Local] default folder sweep of {folder_type}, attempt {attempt} failed after {elapsed:.1?}: {e}"
            );
            false
        }
    }
}

/// Runs against the existing store before the new model is written; re-runnable.
async fn move_environment_grants(store_id: &str) -> Result<(), anyhow::Error> {
    if store_id.is_empty() {
        return Ok(());
    }
    o2_openfga::config::OFGA_STORE_ID.insert("store_id".to_owned(), store_id.to_owned());
    migrations::migrate_synthetic_environment_ids()
        .await
        .map_err(|e| anyhow::anyhow!("moving synthetics environment grants to ids failed: {e}"))
}

/// Runs against the existing store before the new model is written; re-runnable.
async fn delete_retired_secret_store_tuples(
    store_id: &str,
    model_id: &str,
) -> Result<(), anyhow::Error> {
    if store_id.is_empty() {
        return Ok(());
    }
    o2_openfga::config::OFGA_STORE_ID.insert("store_id".to_owned(), store_id.to_owned());
    let model_id = (!model_id.is_empty()).then_some(model_id);
    let deleted = o2_openfga::authorizer::authz::delete_retired_secret_store_tuples(model_id)
        .await
        .map_err(|e| anyhow::anyhow!("removing retired secret store tuples failed: {e}"))?;
    log::info!("[OFGA:Local] removed {deleted} tuples of the retired secret store types");
    Ok(())
}

fn pending_migrations(latest: &str, existing: &str) -> PendingMigrations {
    let mut pending = PendingMigrations::default();

    let meta_version = version_compare::Version::from(latest).unwrap();
    let existing_model_version = version_compare::Version::from(existing).unwrap();
    let v0_0_5 = version_compare::Version::from("0.0.5").unwrap();
    let v0_0_6 = version_compare::Version::from("0.0.6").unwrap();
    let v0_0_8 = version_compare::Version::from("0.0.8").unwrap();
    let v0_0_9 = version_compare::Version::from("0.0.9").unwrap();
    let v0_0_12 = version_compare::Version::from("0.0.12").unwrap();
    let v0_0_13 = version_compare::Version::from("0.0.13").unwrap();
    let v0_0_15 = version_compare::Version::from("0.0.15").unwrap();
    let v0_0_16 = version_compare::Version::from("0.0.16").unwrap();
    let v0_0_17 = version_compare::Version::from("0.0.17").unwrap();
    let v0_0_18 = version_compare::Version::from("0.0.18").unwrap();
    let v0_0_20 = version_compare::Version::from("0.0.20").unwrap();
    let v0_0_21 = version_compare::Version::from("0.0.21").unwrap();
    let v0_0_25 = version_compare::Version::from("0.0.25").unwrap();
    let v0_0_26 = version_compare::Version::from("0.0.26").unwrap();
    let v0_0_27 = version_compare::Version::from("0.0.27").unwrap();
    let v0_0_29 = version_compare::Version::from("0.0.29").unwrap();
    let v0_0_30 = version_compare::Version::from("0.0.30").unwrap();
    let v0_0_31 = version_compare::Version::from("0.0.31").unwrap();
    let v0_0_33 = version_compare::Version::from("0.0.33").unwrap();
    let v0_0_34 = version_compare::Version::from("0.0.34").unwrap();
    let v0_0_35 = version_compare::Version::from("0.0.35").unwrap();
    let v0_0_36 = version_compare::Version::from("0.0.36").unwrap();
    let v0_0_37 = version_compare::Version::from("0.0.37").unwrap();
    let v0_0_38 = version_compare::Version::from("0.0.38").unwrap();
    let v0_0_39 = version_compare::Version::from("0.0.39").unwrap();
    let v0_0_42 = version_compare::Version::from("0.0.42").unwrap();
    let v0_0_46 = version_compare::Version::from("0.0.46").unwrap();
    let v0_0_47 = version_compare::Version::from("0.0.47").unwrap();
    let v0_0_48 = version_compare::Version::from("0.0.48").unwrap();
    let v0_0_50 = version_compare::Version::from("0.0.50").unwrap();
    let v0_0_51 = version_compare::Version::from("0.0.51").unwrap();
    let v0_0_53 = version_compare::Version::from("0.0.53").unwrap();
    let v0_0_54 = version_compare::Version::from("0.0.54").unwrap();
    let v0_0_55 = version_compare::Version::from("0.0.55").unwrap();
    let v0_0_58 = version_compare::Version::from("0.0.58").unwrap();
    let v0_0_59 = version_compare::Version::from("0.0.59").unwrap();

    if meta_version > v0_0_5 && existing_model_version < v0_0_6 {
        pending.pipeline = true;
    }
    if meta_version > v0_0_8 && existing_model_version < v0_0_9 {
        pending.cipher_keys = true;
    }
    if meta_version > v0_0_12 && existing_model_version < v0_0_13 {
        log::info!("[OFGA:Local] Alert folders migration needed");
        pending.alert_folders = true;
    }
    if meta_version > v0_0_15 && existing_model_version < v0_0_16 {
        log::info!("[OFGA:Local] Ratelimit migration needed");
        pending.ratelimit = true;
        pending.service_accounts = true;
    }
    if meta_version > v0_0_17 && existing_model_version < v0_0_18 {
        log::info!("[OFGA:Local] AI chat permissions migration needed");
        pending.ai_chat_permissions = true;
    }
    if existing_model_version < v0_0_20 {
        log::info!("[OFGA:Local] re_patterns permissions migration needed");
        pending.re_pattern_permission = true;
    }
    if existing_model_version < v0_0_21 {
        log::info!("[OFGA:Local] license permissions migration needed");
        pending.license_permission = true;
    }
    if existing_model_version < v0_0_25 {
        log::info!(
            "[OFGA:Local] logs patterns, insights, cache delete permissions migration needed"
        );
        pending.logs_pattern_insights = true;
    }
    if existing_model_version < v0_0_26 {
        log::info!("[OFGA:Local] sourcemap permissions migration needed");
        pending.sourcemap_permission = true;
    }
    if existing_model_version < v0_0_27 {
        log::info!("[OFGA:Local] service_streams permissions migration needed");
        pending.service_streams = true;
    }
    if existing_model_version < v0_0_29 {
        log::info!("[OFGA:Local] ai_toolsets permissions migration needed");
        pending.ai_toolsets = true;
        log::info!("[OFGA:Local] model_pricing permissions migration needed");
        pending.model_pricing = true;
    }
    if existing_model_version < v0_0_30 {
        log::info!("[OFGA:Local] report folders migration needed");
        pending.report_folders = true;
    }
    if existing_model_version < v0_0_31 {
        log::info!("[OFGA:Local] incidents permissions migration needed");
        pending.incidents = true;
    }
    if existing_model_version < v0_0_33 {
        log::info!("[OFGA:Local] anomaly detection permissions migration needed");
        pending.anomaly_detection = true;
    }
    if existing_model_version < v0_0_34 {
        log::info!("[OFGA:Local] billing group migration needed");
        pending.billing_group = true;
    }
    if existing_model_version < v0_0_35 {
        log::info!("[OFGA:Local] online eval permissions migration needed");
        pending.online_eval = true;
    }
    if existing_model_version < v0_0_36 {
        log::info!("[OFGA:Local] synthetics permissions migration needed");
        pending.synthetics = true;
    }
    if existing_model_version < v0_0_37 {
        log::info!("[OFGA:Local] workflows permissions migration needed");
        pending.workflows = true;
    }
    if existing_model_version < v0_0_38 {
        log::info!("[OFGA:Local] stream names migration needed");
        pending.stream_names = true;
    }
    if existing_model_version < v0_0_39 {
        log::info!("[OFGA:Local] annotation queues and datasets permissions migration needed");
        pending.annotation_queues_datasets = true;
    }
    if existing_model_version < v0_0_42 {
        log::info!("[OFGA:Local] LLM workbench permissions migration needed");
        pending.llm_workbench = true;
    }
    // Must track the model version on-call actually shipped at. Gating on an
    // earlier one skips every install already past it — which is every install
    // upgrading through this release — and leaves them with no `owningOrg`
    // tuple, so `viewer from owningOrg` denies every non-root user.
    if existing_model_version < v0_0_46 {
        log::info!("[OFGA:Local] on-call permissions migration needed");
        pending.oncall = true;
    }
    if existing_model_version < v0_0_47 {
        log::info!("[OFGA:Local] workflow folders permissions migration needed");
        pending.workflow_folders = true;
    }
    // 0.0.48: 0.0.47 (workflow folders) is the last version enterprise main shipped.
    if existing_model_version < v0_0_48 {
        log::info!("[OFGA:Local] synthetic environments permissions migration needed");
        pending.synthetic_environments = true;
    }
    // 0.0.49 shipped `prompt` without a back-fill; 0.0.50 covers it and `prompt_label`.
    if existing_model_version < v0_0_50 {
        log::info!("[OFGA:Local] prompt permissions migration needed");
        pending.prompts = true;
    }
    if existing_model_version < v0_0_51 {
        log::info!("[OFGA:Local] prompt folders permissions migration needed");
        pending.prompt_folders = true;
    }
    // 0.0.52 (`rum_analytics`) relies on explicit grants only, so it needs no back-fill.
    if existing_model_version < v0_0_53 {
        log::info!("[OFGA:Local] query history permissions migration needed");
        pending.query_history = true;
    }
    // Gated on the latest model so a 0.0.53 model never back-fills types it lacks.
    if meta_version >= v0_0_54 && existing_model_version < v0_0_54 {
        log::info!("[OFGA:Local] downtimes permissions migration needed");
        pending.downtimes = true;
    }
    if meta_version >= v0_0_55 && existing_model_version < v0_0_55 {
        log::info!("[OFGA:Local] AI chat share permissions migration needed");
        pending.ai_chat_shares = true;
    }
    if meta_version >= v0_0_59 && existing_model_version < v0_0_59 {
        log::info!("[OFGA:Local] fleet permissions migration needed");
        pending.fleet = true;
    }
    // Earlier arms were gated below the version these eleven types shipped at, or missing.
    if meta_version >= v0_0_58 && existing_model_version < v0_0_58 {
        log::info!("[OFGA:Local] missing org-ownership back-fill needed");
        pending.missing_ownership = true;
    }
    let v0_0_60 = version_compare::Version::from("0.0.60").unwrap();
    if meta_version >= v0_0_60 && existing_model_version < v0_0_60 {
        log::info!("[OFGA:Local] public dashboards permissions migration needed");
        pending.public_dashboards = true;
    }
    let v0_0_61 = version_compare::Version::from("0.0.61").unwrap();
    if meta_version >= v0_0_61 && existing_model_version < v0_0_61 {
        log::info!("[OFGA:Local] profiles stream permissions migration needed");
        pending.profiles = true;
    }
    let v0_0_62 = version_compare::Version::from("0.0.62").unwrap();
    if meta_version >= v0_0_62 && existing_model_version < v0_0_62 {
        log::info!("[OFGA:Local] incident integrations permissions migration needed");
        pending.incident_integrations = true;
    }
    // The 0.0.59 arm's unknown `fleet` type got its batch, and every later one, rejected.
    let v0_0_63 = version_compare::Version::from("0.0.63").unwrap();
    if meta_version >= v0_0_63
        && existing_model_version >= v0_0_59
        && existing_model_version < v0_0_63
    {
        log::info!("[OFGA:Local] org-ownership repair back-fill needed");
        pending.ownership_repair = true;
        pending.profiles = true;
    }
    // `telemetry_advisor` (0.0.74), like `alert_calibration`, uses explicit grants only.
    // `security` (0.0.64) and `autoresolve` use explicit grants only; 0.0.67 drops
    // `autoflow_connection`. Per-toolset `ai_toolsets` grants are written lazily: no back-fill.
    // 0.0.65 (`logs_unredacted`) also relies on explicit grants only.
    let v0_0_70 = version_compare::Version::from("0.0.70").unwrap();
    if meta_version >= v0_0_70 && existing_model_version < v0_0_70 {
        log::info!("[OFGA:Local] ai_memory permissions migration needed");
        pending.ai_memory = true;
    }
    // v1.0.x lost whole `_all_` batches to a duplicate tuple; v0.80 to v0.90 parented reports by
    // folder row id. Neither left a version mark, so every older install gets both repairs.
    let v0_0_73 = version_compare::Version::from("0.0.73").unwrap();
    if meta_version >= v0_0_73 && existing_model_version < v0_0_73 {
        log::info!("[OFGA:Local] org-ownership and report parent repair needed");
        pending.ownership_repair = true;
        pending.profiles = true;
        pending.report_parent_repair = true;
    }

    pending
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs the retry loop with no waits over scripted attempt outcomes; returns the attempts
    /// made, as (number, pending types), and the types it gave up on.
    async fn retried(
        outcomes: Vec<Option<Vec<&'static str>>>,
    ) -> (Vec<(usize, Vec<&'static str>)>, Vec<&'static str>) {
        let mut outcomes = outcomes.into_iter();
        let mut attempts = Vec::new();
        let gave_up = retry_default_folder_sweep(&[Duration::ZERO; 3], |pending, number| {
            attempts.push((number, pending));
            let outcome = outcomes.next().expect("an attempt past the cap");
            async move { outcome }
        })
        .await;
        (attempts, gave_up)
    }

    #[tokio::test]
    async fn a_default_folder_sweep_retries_only_the_failed_types_up_to_its_cap() {
        let (attempts, gave_up) = retried(vec![
            Some(vec!["afolder", "dfolder"]),
            Some(vec!["dfolder"]),
            Some(vec![]),
        ])
        .await;
        assert_eq!(
            attempts,
            [
                (1, SELF_PARENT_FOLDER_TYPES.to_vec()),
                (2, vec!["afolder", "dfolder"]),
                (3, vec!["dfolder"]),
            ]
        );
        assert!(gave_up.is_empty());

        let (attempts, gave_up) = retried(vec![Some(vec!["afolder"]); 4]).await;
        assert_eq!(attempts.len(), 4);
        assert_eq!(gave_up, ["afolder"]);

        // Before its first pass, a node that finds the lock held leaves the sweep to the holder.
        let (attempts, gave_up) = retried(vec![None]).await;
        assert_eq!(attempts.len(), 1);
        assert!(gave_up.is_empty());

        let (attempts, gave_up) = retried(vec![Some(vec!["afolder"]), None, Some(vec![])]).await;
        assert_eq!(
            attempts,
            [
                (1, SELF_PARENT_FOLDER_TYPES.to_vec()),
                (2, vec!["afolder"]),
                (3, vec!["afolder"]),
            ]
        );
        assert!(gave_up.is_empty());
    }

    #[test]
    fn test_environment_grants_move_once_when_the_model_reaches_0_0_76() {
        assert!(moves_environment_grants("0.0.75", "0.0.76"));
        assert!(moves_environment_grants("0.0.48", "0.0.77"));
        assert!(!moves_environment_grants("0.0.76", "0.0.76"));
        assert!(!moves_environment_grants("0.0.47", "0.0.76"));
        // A 0.0.75 model never moves grants before the code that reads them by id ships.
        assert!(!moves_environment_grants("0.0.70", "0.0.75"));
    }

    #[test]
    fn test_query_history_back_fill_below_0_0_53() {
        let pending = pending_migrations("0.0.53", "0.0.52");
        assert!(pending.query_history);
        assert!(!pending.prompt_folders);
        assert_eq!(all_org_ownership_keys(&pending), vec!["query_history"]);

        let pending = pending_migrations("0.0.53", "0.0.53");
        assert!(!pending.query_history);
        assert!(all_org_ownership_keys(&pending).is_empty());
    }

    #[test]
    fn test_downtimes_back_fill_below_0_0_54() {
        let pending = pending_migrations("0.0.54", "0.0.53");
        assert!(pending.downtimes);
        assert!(!pending.query_history);
        assert_eq!(
            all_org_ownership_keys(&pending),
            vec!["downtime_folders", "downtimes"]
        );

        let pending = pending_migrations("0.0.54", "0.0.52");
        assert!(pending.downtimes && pending.query_history);

        let pending = pending_migrations("0.0.54", "0.0.54");
        assert!(!pending.downtimes);
        assert!(all_org_ownership_keys(&pending).is_empty());
    }

    #[test]
    fn test_ai_chat_shares_back_fill_below_0_0_55() {
        let pending = pending_migrations("0.0.55", "0.0.54");
        assert!(pending.ai_chat_shares && !pending.downtimes);
        assert_eq!(all_org_ownership_keys(&pending), vec!["ai_chat_shares"]);

        let pending = pending_migrations("0.0.55", "0.0.53");
        assert_eq!(
            all_org_ownership_keys(&pending),
            vec!["downtime_folders", "downtimes", "ai_chat_shares"]
        );

        assert!(!pending_migrations("0.0.54", "0.0.53").ai_chat_shares);
        assert!(all_org_ownership_keys(&pending_migrations("0.0.55", "0.0.55")).is_empty());
    }

    #[test]
    fn fleet_ownership_backfill_keys_on_the_version_fleet_ships_at() {
        assert!(
            pending_migrations("0.0.59", "0.0.58").fleet,
            "the Slack grant shipped 0.0.58 without fleet"
        );
        assert!(!pending_migrations("0.0.58", "0.0.57").fleet);
        assert!(!pending_migrations("0.0.59", "0.0.59").fleet);
        assert!(all_org_ownership_keys(&pending_migrations("0.0.59", "0.0.59")).is_empty());
        let keys = all_org_ownership_keys(&pending_migrations("0.0.59", "0.0.58"));
        assert_eq!(keys, vec!["fleets", "fleet_configs", "fleet_management"]);
        // OpenFGA rejects a batch naming an unknown type, which drops every later batch.
        assert!(keys.iter().all(|key| OFGA_MODELS.contains_key(*key)));
    }

    #[test]
    fn ownership_repair_rewrites_every_org_key_for_installs_past_0_0_59() {
        let mut expected = vec![
            "cipher_keys",
            "ratelimit",
            "service_accounts",
            "ai",
            "re_patterns",
            "license",
            "sourcemaps",
            "service_streams",
            LOGS_INSIGHTS_KEY,
            LOGS_PATTERN_KEY,
            RESULT_LOGS_CACHE_KEY,
            "ai_toolsets",
            "ai_memory",
            "incidents",
            "model_pricing",
            "providers",
            "score_configs",
            "scorers",
            "eval_jobs",
            "playground",
            "annotation_queues",
            "datasets",
            "experiments",
            "remote_tasks",
            "billing_group",
            "synthetic_folder",
            "synthetics",
            "workflows",
            "oncall",
            "oncall_responses",
            "workflow_folder",
            "synthetic_environment",
            "prompts",
            "prompt_labels",
            "prompt_folders",
            "query_history",
            "downtime_folders",
            "downtimes",
            "ai_chat_shares",
            "fleets",
            "fleet_configs",
            "fleet_management",
            "db_monitoring",
            "search_inspector",
            "status_page",
            "mcp",
            "alert_calibration",
            "slack",
            "public_dashboards",
            "profiles",
            "incident_integrations",
            "pipelines",
            "alert_folders",
            "report_folders",
        ];
        expected.sort_unstable();
        for existing in ["0.0.59", "0.0.60", "0.0.61", "0.0.62"] {
            let pending = pending_migrations("0.0.63", existing);
            assert!(pending.ownership_repair && pending.profiles, "{existing}");
            let mut keys = all_org_ownership_keys(&pending);
            keys.sort_unstable();
            keys.dedup();
            assert_eq!(keys, expected, "{existing}");
        }
        // `get_ownership_all_org_tuple` also takes a model type name, e.g. `status_page`.
        let model_types: HashSet<&str> = OFGA_MODELS.values().map(|model| model.key).collect();
        let unknown: Vec<_> = expected
            .iter()
            .filter(|key| !OFGA_MODELS.contains_key(**key) && !model_types.contains(**key))
            .collect();
        assert!(unknown.is_empty(), "{unknown:?}");
        // No DB sweep may ride along: only the ownership tuples are re-written.
        let pending = pending_migrations("0.0.63", "0.0.62");
        assert!(!pending.alert_folders && !pending.report_folders && !pending.pipeline);
        assert!(!pending.prompt_folders && !pending.workflow_folders && !pending.stream_names);
        assert!(!pending.anomaly_detection);
        assert!(pending.writes_pipeline_tuples());
        assert!(pending.writes_alert_folder_tuples() && pending.writes_report_folder_tuples());
        let current = pending_migrations("0.0.63", "0.0.63");
        assert!(!current.writes_pipeline_tuples() && !current.writes_alert_folder_tuples());
        assert!(!current.writes_report_folder_tuples());
        assert!(pending_migrations("0.0.30", "0.0.29").writes_report_folder_tuples());
        assert!(!pending_migrations("0.0.63", "0.0.58").ownership_repair);
        assert!(!pending_migrations("0.0.63", "0.0.63").ownership_repair);
        assert!(!pending_migrations("0.0.62", "0.0.59").ownership_repair);
        assert!(all_org_ownership_keys(&pending_migrations("0.0.63", "0.0.63")).is_empty());
    }

    #[test]
    fn upgrade_repair_at_0_0_73_rewrites_ownership_and_report_parents() {
        // 0.0.31 is v0.80.3, 0.0.44 is v1.0.4, 0.0.53 is v1.1.2, 0.0.63 is v1.2.0.
        for existing in ["0.0.31", "0.0.44", "0.0.53", "0.0.63", "0.0.72"] {
            let pending = pending_migrations("0.0.73", existing);
            assert!(
                pending.ownership_repair && pending.report_parent_repair,
                "{existing}"
            );
            let keys = all_org_ownership_keys(&pending);
            for key in [
                "annotation_queues",
                "datasets",
                "experiments",
                "remote_tasks",
            ] {
                assert!(keys.contains(&key), "{key} missing for {existing}");
            }
            assert!(pending.writes_report_folder_tuples(), "{existing}");
        }
        let current = pending_migrations("0.0.73", "0.0.73");
        assert!(!current.ownership_repair && !current.report_parent_repair);
        assert!(all_org_ownership_keys(&current).is_empty());
        assert!(!pending_migrations("0.0.72", "0.0.44").report_parent_repair);
        assert!(!pending_migrations("0.0.72", "0.0.44").ownership_repair);
    }

    #[test]
    fn test_missing_ownership_back_fill_below_0_0_58() {
        let pending = pending_migrations("0.0.58", "0.0.57");
        assert!(pending.missing_ownership && !pending.ai_chat_shares);
        assert_eq!(
            all_org_ownership_keys(&pending),
            vec![
                "db_monitoring",
                "search_inspector",
                "status_page",
                "mcp",
                "playground",
                "model_pricing",
                LOGS_INSIGHTS_KEY,
                LOGS_PATTERN_KEY,
                RESULT_LOGS_CACHE_KEY,
                "alert_calibration",
                "slack",
            ]
        );

        assert!(all_org_ownership_keys(&pending_migrations("0.0.58", "0.0.58")).is_empty());
        assert!(!pending_migrations("0.0.57", "0.0.57").missing_ownership);
    }

    #[test]
    fn public_dashboards_back_fill_runs_once_across_0_0_60() {
        assert!(pending_migrations("0.0.60", "0.0.59").public_dashboards);
        assert!(!pending_migrations("0.0.60", "0.0.60").public_dashboards);
        assert!(!pending_migrations("0.0.59", "0.0.58").public_dashboards);
        let pending = PendingMigrations {
            public_dashboards: true,
            ..Default::default()
        };
        assert_eq!(all_org_ownership_keys(&pending), vec!["public_dashboards"]);
    }

    #[test]
    fn profiles_back_fill_runs_once_across_0_0_61() {
        assert!(pending_migrations("0.0.61", "0.0.60").profiles);
        assert!(!pending_migrations("0.0.61", "0.0.61").profiles);
        assert!(!pending_migrations("0.0.60", "0.0.59").profiles);
        assert_eq!(
            all_org_ownership_keys(&pending_migrations("0.0.61", "0.0.60")),
            vec!["profiles"]
        );
        assert!(OFGA_MODELS.contains_key("profiles"));
    }

    #[test]
    fn ai_memory_back_fill_runs_once_across_0_0_70() {
        // Main's 0.0.66 to 0.0.69 shipped without `ai_memory`, so each of them still needs it.
        let pending = pending_migrations("0.0.70", "0.0.69");
        assert!(pending.ai_memory && !pending.incident_integrations);
        assert_eq!(all_org_ownership_keys(&pending), vec!["ai_memory"]);
        assert!(pending_migrations("0.0.70", "0.0.65").ai_memory);
        assert!(!pending_migrations("0.0.70", "0.0.70").ai_memory);
        assert!(!pending_migrations("0.0.69", "0.0.68").ai_memory);
        assert!(OFGA_MODELS.contains_key("ai_memory"));
    }

    #[test]
    fn incident_integrations_back_fill_runs_once_across_0_0_62() {
        let pending = pending_migrations("0.0.62", "0.0.61");
        assert!(pending.incident_integrations && !pending.profiles);
        assert_eq!(
            all_org_ownership_keys(&pending),
            vec!["incident_integrations"]
        );
        assert!(!pending_migrations("0.0.62", "0.0.62").incident_integrations);
        assert!(!pending_migrations("0.0.61", "0.0.60").incident_integrations);
    }

    #[test]
    fn retired_secret_store_sweep_runs_only_from_models_that_defined_the_types() {
        for version in ["0.0.71", "0.0.72", "0.0.73"] {
            assert!(holds_retired_secret_store_types(version), "{version}");
        }
        for version in ["0.0.5", "0.0.69", "0.0.70", "0.0.74", "0.0.80", "garbage"] {
            assert!(!holds_retired_secret_store_types(version), "{version}");
        }
    }
}
