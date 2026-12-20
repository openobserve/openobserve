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

use config::{
    TIMESTAMP_COL_NAME, ider,
    meta::{
        alerts::{
            Operator,
            condition_ops::{MAX_REGEX_PATTERN_LEN, validate_condition_value},
        },
        dashboards::{Dashboard, ListDashboardsParams, v8},
        folder::{DEFAULT_FOLDER, Folder, FolderType},
        stream::{DistinctField, StreamType},
        system_settings::SettingScope,
    },
    utils::time::now_micros,
};
use db::{
    authz::{remove_ownership, set_ownership},
    system_settings,
};
use futures::future::join_all;
use hashbrown::HashMap;
use infra::{
    errors::{DbError, Error as InfraError, PutDashboardError},
    schema::get_stream_setting_fts_fields,
    table::{
        self,
        dashboards::{DashboardRef, PutMode},
        distinct_values::{DistinctFieldRecord, OriginType},
    },
};
use stream::save_stream_settings;

use super::{db::distinct_values, folders};
use crate::common::meta::authz::Authz;
pub mod prom_variables;
pub mod reports;
pub mod timed_annotations;

#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::common::config::get_config as get_o2_config;
#[cfg(feature = "enterprise")]
use o2_openfga::{
    authorizer::authz::{get_ofga_type, remove_parent_relation, set_parent_relation},
    config::get_config as get_openfga_config,
};

#[cfg(feature = "enterprise")]
use crate::auth::{try_check_folder_write_permissions, try_check_permissions};

/// Org-setting key holding the "pin dashboard to Home" snapshot
/// (`{ dashboardId, folderId, label }`). Kept in sync when the pinned
/// dashboard is moved or deleted so the pin never goes stale.
const HOME_DASHBOARD_SETTING_KEY: &str = "home_dashboard";

/// Mirrors `ANNOTATION_FILTER_OPERATORS` in `web/src/utils/dashboard/validateAnnotationSources.ts`.
const ANNOTATION_FILTER_OPERATORS: &[&str] = &[
    "=",
    "!=",
    ">=",
    "<=",
    ">",
    "<",
    "Contains",
    "NotContains",
    "contains",
    "not_contains",
    "is_null",
    "is_not_null",
    "is_empty",
    "is_not_empty",
    "in",
    "not_in",
    "starts_with",
    "ends_with",
    "re_match",
    "re_not_match",
];

/// An error that occurs interacting with dashboards.
#[derive(Debug, thiserror::Error)]
pub enum DashboardError {
    /// An error that occurs while interacting with the database through the
    /// [infra] crate.
    #[error("InfraError# {0}")]
    InfraError(#[from] infra::errors::Error),

    /// Error that occurs when trying to access a dashboard that cannot be
    /// found.
    #[error("dashboard not found")]
    DashboardNotFound,

    /// Error that occurs when trying to update a dashboard using a missing hash
    /// value or a hash value that cannot be parsed as an [i64].
    #[error("tried to update dashboard using hash that cannot be parsed")]
    UpdateMissingHash,

    /// Error that occurs when trying to update a dashboard using a stale hash.
    /// This occurs when the two clients attempt to update the dashboard
    /// concurrently.
    #[error("tried to update dashboard using conflicting hash")]
    UpdateConflictingHash,

    /// Error that occurs when trying to create an update a dashboard but not
    /// title is provided.
    #[error("dashboard cannot have empty title")]
    PutMissingTitle,

    /// Error that occurs when trying to move a dashboard but either the source
    /// or destination folder is not specified.
    #[error("missing source or destination folder for dashboard move")]
    MoveMissingFolderParam,

    #[error("dashboard is no longer in the requested source folder")]
    MoveSourceFolderChanged,

    /// Error that occurs when trying to move a dashboard but either the source
    /// or destination folder is not specified.
    #[error("error deleting the dashboard {0} from old folder {1} : {2}")]
    MoveDashboardDeleteOld(String, String, String),

    /// Error that occurs when trying to move a dashboard to a destination
    /// folder that cannot be found.
    #[error("error moving dashboard to folder that cannot be found")]
    MoveDestinationFolderNotFound,

    /// Error that occurs when trying to create a dashboard in a folder that
    /// cannot be found.
    #[error("error creating dashboard in folder that cannot be found")]
    CreateFolderNotFound,

    /// Error that occurs when trying to create a destination folder for a new
    /// dashboard.
    #[error("error creating default folder")]
    CreateDefaultFolder,

    /// Error that occurs when the user making the api call is not found.
    #[error("user not found")]
    UserNotFound,

    /// Error that occurs when trying to get the list of dashboards that a user is permitted to
    /// get.
    #[error(transparent)]
    ListPermittedDashboardsError(anyhow::Error),

    #[error("Permission denied")]
    PermissionDenied,

    /// OpenFGA could not answer a permission check; a 503, never a refusal.
    #[error("{0}")]
    AuthzUnavailable(crate::authz::unavailable::AuthzUnavailable),

    #[error("panel operations are only supported for v8 dashboards")]
    PanelUnsupportedVersion,

    #[error("tab not found: {0}")]
    TabNotFound(String),

    #[error("panel not found: {0}")]
    PanelNotFound(String),

    #[error("panel with id {0} already exists in tab {1}")]
    PanelAlreadyExists(String, String),

    /// Error that occurs when a dashboard has more than `v8::MAX_ANNOTATION_SOURCES` sources.
    #[error("a dashboard can have at most {0} annotation sources")]
    TooManyAnnotationSources(usize),

    /// Error that occurs when an `annotationSources` entry fails structural validation.
    #[error("invalid annotation source: {0}")]
    InvalidAnnotationSource(String),
}

async fn add_distinct_field_entry(
    dashboard_id: &str,
    org: &str,
    stream: &str,
    stype: String,
    field: &str,
) -> Result<(), anyhow::Error> {
    log::info!(
        "adding distinct field {stype} {org}/{stream} : {field} for dashboard {dashboard_id}"
    );
    let record = DistinctFieldRecord::new(
        OriginType::Dashboard,
        dashboard_id,
        org,
        stream,
        stype,
        field,
    );
    distinct_values::add(record)
        .await
        .map_err(|e| anyhow::anyhow!("error in adding distinct value record : {e}"))
}

async fn remove_distinct_field_entry(
    dashboard_id: &str,
    org: &str,
    stream: &str,
    stype: String,
    field: &str,
) -> Result<(), anyhow::Error> {
    log::info!(
        "removing distinct field {stype} {org}/{stream} : {field} for dashboard {dashboard_id}"
    );
    let record = DistinctFieldRecord::new(
        OriginType::Dashboard,
        dashboard_id,
        org,
        stream,
        stype,
        field,
    );
    distinct_values::remove(record)
        .await
        .map_err(|e| anyhow::anyhow!("error in removing distinct value record : {e}"))
}

async fn update_distinct_variables(
    org_id: &str,
    old_dash: Option<Dashboard>,
    new_dash: &Dashboard,
) -> Result<(), anyhow::Error> {
    let mut old_variables = get_query_variables(old_dash.as_ref());
    let new_variables = get_query_variables(Some(new_dash));

    let dashboard_id = new_dash.dashboard_id().unwrap();

    if !new_variables.is_empty() {
        for ((name, typ), fields) in new_variables.into_iter() {
            // local editable copy; persisted via save_stream_settings below
            let mut stream_settings = infra::schema::get_settings(org_id, &name, typ)
                .await
                .map(|s| (*s).clone())
                .unwrap_or_default();
            // we only store distinct values for logs and traces -
            // if anything else, we can ignore.
            if !matches!(typ, StreamType::Logs | StreamType::Traces) {
                continue;
            }
            // get entry from previous variables corresponding to this stream
            let old_fields = old_variables
                .remove(&(name.to_owned(), typ))
                .unwrap_or_default();
            let mut _new_added = false;

            let _fts = get_stream_setting_fts_fields(&Some(stream_settings.clone()));
            for f in fields.iter() {
                // we ignore full text search no matter what
                if _fts.contains(f) {
                    continue;
                }

                if f == "count" || f == TIMESTAMP_COL_NAME {
                    // these are reserved fields
                    continue;
                }
                // we add entry for all the fields, because we need mappings for each individual
                // origin-stream-field mapping. The duplicates are handled in add function, so
                // we can call it for each field without issues
                add_distinct_field_entry(dashboard_id, org_id, &name, typ.to_string(), f).await?;
                let _temp = DistinctField {
                    name: f.to_owned(),
                    added_ts: now_micros(),
                };
                if !stream_settings.distinct_value_fields.contains(&_temp) {
                    stream_settings.distinct_value_fields.push(_temp);
                    _new_added = true;
                }
            }
            // here we check if any of the fields used in previous version are no longer used
            // if so, remove their entry.
            for f in old_fields {
                if !fields.contains(&f) {
                    remove_distinct_field_entry(dashboard_id, org_id, &name, typ.to_string(), &f)
                        .await?;
                }
            }
            if _new_added {
                save_stream_settings(org_id, &name, typ, stream_settings).await?;
            }
        }

        // finally, whatever stream remains in the old variables
        // it has all corresponding fields removed, so remove those as well
        for ((name, typ), fields) in old_variables.into_iter() {
            for f in fields {
                remove_distinct_field_entry(dashboard_id, org_id, &name, typ.to_string(), &f)
                    .await?;
            }
        }
    } else {
        // I guess all the variables were removed from the dashboard.
        // we can batch remove all entries belonging to this dashboard.
        distinct_values::batch_remove(OriginType::Dashboard, dashboard_id).await?
    }
    Ok(())
}

macro_rules! _get_variables {
    ($map:ident, $dash:ident) => {
        _get_variables!($map, $dash, |_qd| false)
    };
    ($map:ident, $dash:ident, $runs_own_query:expr) => {
        if let Some(vars) = &$dash.variables {
            for v in vars.list.iter() {
                if let Some(ref qd) = v.query_data {
                    // FE uses $ to reference variables,
                    // stream name itself can come from variable
                    // so we skip it if it starts with $
                    if qd.stream.starts_with("$") {
                        continue;
                    }
                    if $runs_own_query(qd) || qd.stream.is_empty() || qd.field.is_empty() {
                        continue;
                    }
                    $map.entry((qd.stream.clone(), qd.stream_type))
                        .or_default()
                        .push(qd.field.clone());
                }
            }
        }
    };
}

pub fn get_query_variables(
    dashboard: Option<&Dashboard>,
) -> HashMap<(String, StreamType), Vec<String>> {
    let mut map: HashMap<(String, StreamType), Vec<String>> = HashMap::new();
    let dashboard = if let Some(d) = dashboard {
        d
    } else {
        return map;
    };
    match dashboard.version {
        1 => {
            let dash = dashboard.v1.as_ref().unwrap();
            _get_variables!(map, dash);
        }
        2 => {
            let dash = dashboard.v2.as_ref().unwrap();
            _get_variables!(map, dash);
        }
        3 => {
            let dash = dashboard.v3.as_ref().unwrap();
            _get_variables!(map, dash);
        }
        4 => {
            let dash = dashboard.v4.as_ref().unwrap();
            _get_variables!(map, dash);
        }
        5 => {
            let dash = dashboard.v5.as_ref().unwrap();
            _get_variables!(map, dash);
        }
        6 => {
            let dash = dashboard.v6.as_ref().unwrap();
            _get_variables!(map, dash);
        }
        7 => {
            let dash = dashboard.v7.as_ref().unwrap();
            _get_variables!(map, dash);
        }
        8 => {
            let dash = dashboard.v8.as_ref().unwrap();
            // A custom query variable never reads the distinct values of its stream/field.
            _get_variables!(map, dash, |qd: &v8::QueryData| qd
                .query
                .as_deref()
                .is_some_and(|q| !q.trim().is_empty()));
        }
        _ => {
            unreachable!("we only have 8 dashboard versions")
        }
    }
    map
}

#[tracing::instrument(skip(dashboard))]
pub async fn create_dashboard(
    org_id: &str,
    folder_id: &str,
    dashboard: Dashboard,
) -> Result<Dashboard, DashboardError> {
    // NOTE: Overwrite whatever `dashboard_id` the client has sent us
    // If folder is default folder & doesn't exist then create it

    let folder_exists =
        table::folders::exists_primary(org_id, folder_id, FolderType::Dashboards).await?;
    let dashboard = if folder_exists {
        let dashboard_id = ider::generate();
        let saved = put(
            org_id,
            &dashboard_id,
            folder_id,
            None,
            dashboard,
            None,
            true,
        )
        .await?;
        set_ownership(
            org_id,
            "dashboards",
            Authz {
                obj_id: dashboard_id,
                parent_type: "folders".to_owned(),
                parent: folder_id.to_owned(),
            },
        )
        .await;
        Ok(saved)
    } else if folder_id == DEFAULT_FOLDER {
        folders::ensure_default_folder(org_id, FolderType::Dashboards)
            .await
            .map_err(|e| {
                log::error!("[dashboards] creating default folder for org {org_id}: {e}");
                DashboardError::CreateDefaultFolder
            })?;
        let dashboard_id = ider::generate();
        let saved = put(
            org_id,
            &dashboard_id,
            folder_id,
            None,
            dashboard,
            None,
            true,
        )
        .await?;
        set_ownership(
            org_id,
            "dashboards",
            Authz {
                obj_id: dashboard_id,
                parent_type: "folders".to_owned(),
                parent: folder_id.to_owned(),
            },
        )
        .await;
        Ok(saved)
    } else {
        Err(DashboardError::CreateFolderNotFound)
    }?;

    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        let _ = o2_enterprise::enterprise::super_cluster::queue::dashboards_put(
            org_id,
            folder_id,
            dashboard.clone(),
        )
        .await;
    }

    Ok(dashboard)
}

#[tracing::instrument(skip(dashboard))]
pub async fn update_dashboard(
    org_id: &str,
    dashboard_id: &str,
    folder_id: &str,
    dashboard: Dashboard,
    hash: Option<&str>,
) -> Result<Dashboard, DashboardError> {
    let dashboard = put(
        org_id,
        dashboard_id,
        folder_id,
        None,
        dashboard,
        hash,
        false,
    )
    .await?;

    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        let _ = o2_enterprise::enterprise::super_cluster::queue::dashboards_put(
            org_id,
            folder_id,
            dashboard.clone(),
        )
        .await;
    }

    Ok(dashboard)
}

#[tracing::instrument]
pub async fn list_dashboards(
    user_id: &str,
    params: ListDashboardsParams,
) -> Result<Vec<(Folder, Dashboard)>, DashboardError> {
    let org_id = params.org_id.clone();
    let folder_id = params.folder_id.clone();
    let dashboards = table::dashboards::list(params).await?;
    let dashboards = filter_permitted_dashboards(&org_id, user_id, dashboards, folder_id).await?;
    Ok(dashboards)
}

#[tracing::instrument]
pub async fn get_dashboard(org_id: &str, dashboard_id: &str) -> Result<Dashboard, DashboardError> {
    table::dashboards::get_by_id(org_id, dashboard_id)
        .await?
        .ok_or(DashboardError::DashboardNotFound)
        .map(|(_f, d)| d)
}

/// Given the current `home_dashboard` setting value, returns the new `folderId`
/// to persist when `dashboard_id` is moved to `to_folder` — or `None` if the
/// setting does not pin this dashboard, or the folder is already correct.
fn home_pin_move_target(
    value: &serde_json::Value,
    dashboard_id: &str,
    to_folder: &str,
) -> Option<String> {
    let pins_this = value.get("dashboardId").and_then(|v| v.as_str()) == Some(dashboard_id);
    let folder_changed = value.get("folderId").and_then(|v| v.as_str()) != Some(to_folder);
    if pins_this && folder_changed {
        Some(to_folder.to_string())
    } else {
        None
    }
}

/// Returns true if the `home_dashboard` setting pins `dashboard_id` and should
/// therefore be cleared when that dashboard is deleted.
fn home_pin_should_clear(value: &serde_json::Value, dashboard_id: &str) -> bool {
    value.get("dashboardId").and_then(|v| v.as_str()) == Some(dashboard_id)
}

/// Keep the org's pinned `home_dashboard` setting in sync when the pinned
/// dashboard is moved: if the setting points at `dashboard_id`, update its
/// `folderId` to `to_folder`. Best-effort — never fails the caller.
async fn reconcile_home_dashboard_on_move(org_id: &str, dashboard_id: &str, to_folder: &str) {
    let setting = match system_settings::get(
        &SettingScope::Org,
        Some(org_id),
        None,
        HOME_DASHBOARD_SETTING_KEY,
    )
    .await
    {
        Ok(Some(s)) => s,
        Ok(None) => return, // no pin for this org
        Err(e) => {
            log::error!(
                "[Dashboard] reconcile home_dashboard (move) read failed for org {org_id}: {e}"
            );
            return;
        }
    };

    let Some(new_folder) = home_pin_move_target(&setting.setting_value, dashboard_id, to_folder)
    else {
        return;
    };

    let mut updated = setting;
    if let Some(obj) = updated.setting_value.as_object_mut() {
        obj.insert(
            "folderId".to_string(),
            serde_json::Value::String(new_folder),
        );
    } else {
        return; // malformed value; leave it alone
    }

    if let Err(e) = system_settings::set(&updated).await {
        log::error!(
            "[Dashboard] reconcile home_dashboard (move) write failed for org {org_id}: {e}"
        );
    }
}

/// Drops the dashboard's distinct-value rows and its ownership tuples.
async fn forget_dashboard(
    org_id: &str,
    dashboard_id: &str,
    folder_id: &str,
) -> Result<(), DashboardError> {
    distinct_values::batch_remove(OriginType::Dashboard, dashboard_id).await?;
    let dashboard = Authz {
        obj_id: dashboard_id.to_owned(),
        parent_type: "folders".to_owned(),
        parent: folder_id.to_owned(),
    };
    remove_ownership(org_id, "dashboards", dashboard).await;
    Ok(())
}

/// Clear the org's pinned `home_dashboard` setting when the pinned dashboard is
/// deleted. Best-effort — never fails the caller.
async fn reconcile_home_dashboard_on_delete(org_id: &str, dashboard_id: &str) {
    let setting = match system_settings::get(
        &SettingScope::Org,
        Some(org_id),
        None,
        HOME_DASHBOARD_SETTING_KEY,
    )
    .await
    {
        Ok(Some(s)) => s,
        Ok(None) => return,
        Err(e) => {
            log::error!(
                "[Dashboard] reconcile home_dashboard (delete) read failed for org {org_id}: {e}"
            );
            return;
        }
    };

    if !home_pin_should_clear(&setting.setting_value, dashboard_id) {
        return;
    }

    if let Err(e) = system_settings::delete(
        &SettingScope::Org,
        Some(org_id),
        None,
        HOME_DASHBOARD_SETTING_KEY,
    )
    .await
    {
        log::error!("[Dashboard] reconcile home_dashboard (delete) failed for org {org_id}: {e}");
    }
}

#[tracing::instrument]
pub async fn delete_dashboard(org_id: &str, dashboard_id: &str) -> Result<(), DashboardError> {
    let Some((folder, _dashboard)) =
        table::dashboards::get_by_id_primary(org_id, dashboard_id).await?
    else {
        return Err(DashboardError::DashboardNotFound);
    };
    let orphaned_reports =
        table::dashboards::delete_from_folder(org_id, &folder.folder_id, dashboard_id).await?;
    for (report_id, report_folder_id) in orphaned_reports {
        reports::forget_deleted(org_id, &report_id, &report_folder_id).await;
    }
    // Keep the org's "pin to Home" setting from dangling on a deleted dashboard.
    reconcile_home_dashboard_on_delete(org_id, dashboard_id).await;
    // A public link must not outlive its dashboard; a failure shows it as "dashboard deleted".
    if let Err(e) = crate::public_dashboards::revoke_all_for_dashboard(org_id, dashboard_id).await {
        log::error!("[Dashboard] error revoking public links of {dashboard_id}: {e}");
    }
    if let Err(e) = infra::coordinator::dashboards::emit_delete_event(org_id, dashboard_id).await {
        log::error!("[Dashboard] error emitting coordinator delete event for {dashboard_id}: {e}");
    }
    db::dashboards::cache_remove(org_id, dashboard_id);
    distinct_values::batch_remove(OriginType::Dashboard, dashboard_id).await?;
    remove_ownership(
        org_id,
        "dashboards",
        Authz {
            obj_id: dashboard_id.to_owned(),
            parent_type: "folders".to_owned(),
            parent: folder.folder_id.clone(),
        },
    )
    .await;

    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        let _ = o2_enterprise::enterprise::super_cluster::queue::dashboards_delete(
            org_id,
            &folder.folder_id,
            dashboard_id,
        )
        .await;
    }

    Ok(())
}

pub async fn delete_by_org(org_id: &str) -> Result<(), DashboardError> {
    system_settings::delete(
        &SettingScope::Org,
        Some(org_id),
        None,
        HOME_DASHBOARD_SETTING_KEY,
    )
    .await?;
    let dashboards = table::dashboards::list_ids_by_org(org_id).await?;
    let local = |(dashboard_id, _): (String, String)| async move {
        db::dashboards::cache_remove(org_id, &dashboard_id);
    };
    let broadcast = |(dashboard_id, _): (String, String)| async move {
        infra::coordinator::dashboards::emit_delete_event(org_id, &dashboard_id).await?;
        Ok::<(), DashboardError>(())
    };
    db::teardown::evict_then_delete(
        dashboards,
        &local,
        &broadcast,
        |(dashboard_id, folder_id): (String, String)| async move {
            forget_dashboard(org_id, &dashboard_id, &folder_id).await?;
            let orphaned =
                table::dashboards::delete_from_folder(org_id, &folder_id, &dashboard_id).await?;
            // Deleted before the reports step lists rows, so their tuples go here.
            for (report_id, report_folder_id) in orphaned {
                reports::forget_deleted(org_id, &report_id, &report_folder_id).await;
            }
            Ok(())
        },
    )
    .await?;
    // A retry must also evict rows that appeared after the initial listing.
    for (dashboard_id, folder_id) in table::dashboards::delete_by_org(org_id).await? {
        forget_dashboard(org_id, &dashboard_id, &folder_id).await?;
        let item = (dashboard_id, folder_id);
        db::teardown::evict(local(item.clone()), broadcast(item)).await?;
    }
    Ok(())
}

#[tracing::instrument]
pub async fn move_dashboard(
    org_id: &str,
    dashboard_id: &str,
    from_folder: Option<&str>,
    to_folder: &str,
    _user_id: &str,
    _check_openfga: bool,
) -> Result<(), DashboardError> {
    if !table::folders::exists_primary(org_id, to_folder, FolderType::Dashboards).await? {
        return Err(DashboardError::MoveDestinationFolderNotFound);
    };

    let (curr_folder, dashboard) = table::dashboards::get_by_id_primary(org_id, dashboard_id)
        .await?
        .ok_or(DashboardError::DashboardNotFound)?;

    if from_folder.is_some_and(|from| from != curr_folder.folder_id) {
        return Err(DashboardError::MoveSourceFolderChanged);
    }

    #[cfg(feature = "enterprise")]
    if _check_openfga && get_openfga_config().enabled {
        // TODO: Try to make a single call for all alerts
        if !try_check_permissions(
            dashboard_id,
            org_id,
            _user_id,
            "dashboards",
            "PUT",
            Some(&curr_folder.folder_id),
            false,
            true,
            false,
        )
        .await
        .map_err(DashboardError::AuthzUnavailable)?
        {
            return Err(DashboardError::PermissionDenied);
        }
    }

    // Outside `_check_openfga`: the source gate differs per route (the single
    // move relies on the middleware), but the destination is never authorized
    // anywhere else, so this must run for every caller.
    #[cfg(feature = "enterprise")]
    if get_openfga_config().enabled
        && !try_check_folder_write_permissions(org_id, _user_id, "folders", to_folder)
            .await
            .map_err(DashboardError::AuthzUnavailable)?
    {
        return Err(DashboardError::PermissionDenied);
    }

    let hash = dashboard.hash.clone();
    let _updated_dashboard = put(
        org_id,
        dashboard_id,
        &curr_folder.folder_id,
        Some(to_folder),
        dashboard,
        Some(&hash),
        false,
    )
    .await?;

    // Keep the org's "pin to Home" setting pointing at the new folder.
    reconcile_home_dashboard_on_move(org_id, dashboard_id, to_folder).await;

    #[cfg(feature = "enterprise")]
    {
        if get_o2_config().super_cluster.enabled {
            let _ = o2_enterprise::enterprise::super_cluster::queue::dashboards_put_v2(
                org_id,
                &curr_folder.folder_id,
                Some(to_folder),
                _updated_dashboard,
            )
            .await;
        }
        // A same-folder move would delete the only parent tuple, cutting off folder grants.
        if get_openfga_config().enabled && curr_folder.folder_id != to_folder {
            set_parent_relation(
                org_id,
                dashboard_id,
                &get_ofga_type("dashboards"),
                to_folder,
                &get_ofga_type("folders"),
            )
            .await;
            remove_parent_relation(
                org_id,
                dashboard_id,
                &get_ofga_type("dashboards"),
                &curr_folder.folder_id,
                &get_ofga_type("folders"),
            )
            .await;
        }
    }

    Ok(())
}

#[tracing::instrument]
pub async fn move_dashboards(
    org_id: &str,
    dashboard_ids: &[String],
    to_folder: &str,
    user_id: &str,
    check_openfga: bool,
) -> Result<(), DashboardError> {
    if !table::folders::exists_primary(org_id, to_folder, FolderType::Dashboards).await? {
        return Err(DashboardError::MoveDestinationFolderNotFound);
    };

    let futs = distinct_ids(dashboard_ids)
        .into_iter()
        .map(|d_id| move_dashboard(org_id, d_id, None, to_folder, user_id, check_openfga));
    let _ = join_all(futs)
        .await
        .into_iter()
        .collect::<Result<Vec<_>, _>>()?;

    Ok(())
}

/// The ids in first-seen order, so a repeated id is moved once and can't race itself into a 409.
fn distinct_ids(ids: &[String]) -> Vec<&str> {
    let mut seen = std::collections::HashSet::new();
    ids.iter()
        .map(String::as_str)
        .filter(|id| seen.insert(*id))
        .collect()
}

#[tracing::instrument(skip(dashboard))]
async fn put(
    org_id: &str,
    dashboard_id: &str,
    folder_id: &str,
    new_folder_id: Option<&str>,
    mut dashboard: Dashboard,
    hash: Option<&str>,
    create: bool,
) -> Result<Dashboard, DashboardError> {
    let old_version =
        table::dashboards::get_from_folder_primary(org_id, folder_id, dashboard_id).await?;
    let mode = put_mode(old_version.as_ref(), hash, create)?;

    let title = checked_title(&dashboard)?;
    dashboard.set_title(title.clone());
    checked_annotation_sources_count(&dashboard)?;
    checked_annotation_sources(&mut dashboard)?;
    prune_annotation_source_panels(&mut dashboard);

    dashboard.set_dashboard_id(dashboard_id.to_owned());
    // Public links detect edits by this stamp, so every writer gets it, not only the UI.
    dashboard.set_updated_at();
    let dash = table::dashboards::put(org_id, folder_id, new_folder_id, dashboard, false, mode)
        .await
        .map_err(|e| put_error(e, new_folder_id.is_some()))?;
    // After the write so a losing save can't touch them; logged only, as the save has landed.
    if let Err(e) = update_distinct_variables(org_id, old_version, &dash).await {
        log::error!(
            "[Dashboard] error updating distinct values for {org_id}/{dashboard_id} after save: {e}"
        );
    }
    if let Some(id) = dash.dashboard_id() {
        // Before the event: its re-read of the primary must land last, in case a delete raced.
        db::dashboards::cache_upsert(DashboardRef {
            org_id: org_id.to_string(),
            dashboard_id: id.to_string(),
            title,
            folder_id: new_folder_id.unwrap_or(folder_id).to_string(),
        });
        if let Err(e) = infra::coordinator::dashboards::emit_put_event(org_id, id).await {
            log::error!("[Dashboard] error emitting coordinator put event for {id}: {e}");
        }
    }
    Ok(dash)
}

/// Updates the row `existing` was read from, guarded by its hash, or creates one when asked to.
fn put_mode(
    existing: Option<&Dashboard>,
    hash: Option<&str>,
    create: bool,
) -> Result<PutMode, DashboardError> {
    match existing {
        Some(existing) => {
            check_update_hash(existing, hash)?;
            Ok(PutMode::Update {
                expected_updated_at: existing.updated_at,
            })
        }
        None if create => Ok(PutMode::Create),
        None => Err(DashboardError::DashboardNotFound),
    }
}

/// Answers a lost conditional write as the stale-hash and missing-dashboard paths do.
fn put_error(e: InfraError, moving: bool) -> DashboardError {
    match e {
        InfraError::DbError(DbError::PutDashboard(PutDashboardError::FolderDoesNotExist))
            if moving =>
        {
            DashboardError::MoveDestinationFolderNotFound
        }
        InfraError::DbError(DbError::PutDashboard(PutDashboardError::NotFound)) => {
            DashboardError::DashboardNotFound
        }
        InfraError::DbError(DbError::PutDashboard(PutDashboardError::Conflict)) => {
            DashboardError::UpdateConflictingHash
        }
        e => e.into(),
    }
}

/// Internal helper function find dashboard and its folder by id.
///
/// Used by self_reporting to enrich dashboard SearchEventContext
pub(crate) async fn get_folder_and_dashboard(
    org_id: &str,
    dashboard_id: &str,
) -> Result<(Folder, Dashboard), DashboardError> {
    table::dashboards::get_by_id(org_id, dashboard_id)
        .await?
        .ok_or(DashboardError::DashboardNotFound)
}

/// Computes an auto-layout position for a new panel based on existing panels.
///
/// Grid is 192 columns wide. Default panel size: w=96, h=18.
/// Places the new panel to the right of the last panel if there is room,
/// otherwise below all existing panels.
fn compute_panel_layout(
    panels: &[v8::Panel],
    override_w: Option<i64>,
    override_h: Option<i64>,
) -> v8::Layout {
    let w = override_w.unwrap_or(96);
    let h = override_h.unwrap_or(18);

    if panels.is_empty() {
        return v8::Layout {
            x: 0,
            y: 0,
            w,
            h,
            i: 1,
        };
    }

    let default_layout = v8::Layout::default();
    let mut max_i: i64 = 0;
    let mut max_y: i64 = 0;
    let mut last_panel: Option<&v8::Panel> = None;

    for panel in panels {
        let layout = panel.layout.as_ref().unwrap_or(&default_layout);
        if layout.i > max_i {
            max_i = layout.i;
        }
        if layout.y > max_y || (layout.y == max_y && last_panel.is_none()) {
            max_y = layout.y;
            last_panel = Some(panel);
        } else if layout.y == max_y
            && last_panel.is_some_and(|lp| {
                let lp_layout = lp.layout.as_ref().unwrap_or(&default_layout);
                layout.x + layout.w > lp_layout.x + lp_layout.w
            })
        {
            last_panel = Some(panel);
        }
    }

    let new_i = max_i + 1;

    // Try to place to the right of the last panel
    if let Some(lp) = last_panel {
        let lp_layout = lp.layout.as_ref().unwrap_or(&default_layout);
        let remaining = 192 - (lp_layout.x + lp_layout.w);
        if remaining >= w {
            return v8::Layout {
                x: lp_layout.x + lp_layout.w,
                y: lp_layout.y,
                w,
                h,
                i: new_i,
            };
        }
    }

    // Place below all existing panels
    let max_bottom = panels
        .iter()
        .map(|p| {
            let layout = p.layout.as_ref().unwrap_or(&default_layout);
            layout.y + layout.h
        })
        .max()
        .unwrap_or(0);

    v8::Layout {
        x: 0,
        y: max_bottom,
        w,
        h,
        i: new_i,
    }
}

/// Adds a panel to an existing dashboard.
///
/// Auto-computes layout if the caller does not set explicit x/y values.
/// Returns the panel as stored, the new dashboard hash, and the resolved tab ID.
#[tracing::instrument(skip(panel))]
pub async fn add_panel_to_dashboard(
    org_id: &str,
    dashboard_id: &str,
    folder_id: &str,
    hash: &str,
    tab_id: Option<&str>,
    panel: v8::Panel,
) -> Result<(v8::Panel, String, String), DashboardError> {
    let mut dashboard = table::dashboards::get_from_folder_primary(org_id, folder_id, dashboard_id)
        .await?
        .ok_or(DashboardError::DashboardNotFound)?;
    let (panel, resolved_tab_id) = insert_panel(&mut dashboard, tab_id, panel)?;

    let saved = put(
        org_id,
        dashboard_id,
        folder_id,
        None,
        dashboard,
        Some(hash),
        false,
    )
    .await?;
    let new_hash = saved.hash.clone();

    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        let _ = o2_enterprise::enterprise::super_cluster::queue::dashboards_put(
            org_id, folder_id, saved,
        )
        .await;
    }

    Ok((panel, new_hash, resolved_tab_id))
}

/// Adds `panel` to `dashboard` as [`add_panel_to_dashboard`] stores it; returns it and its tab ID.
pub fn insert_panel(
    dashboard: &mut Dashboard,
    tab_id: Option<&str>,
    mut panel: v8::Panel,
) -> Result<(v8::Panel, String), DashboardError> {
    let v8_dash = dashboard
        .v8
        .as_mut()
        .ok_or(DashboardError::PanelUnsupportedVersion)?;

    // Resolve tab
    let tab = if let Some(tid) = tab_id {
        v8_dash
            .tabs
            .iter_mut()
            .find(|t| t.tab_id == tid)
            .ok_or_else(|| DashboardError::TabNotFound(tid.to_string()))?
    } else {
        v8_dash
            .tabs
            .first_mut()
            .ok_or_else(|| DashboardError::TabNotFound("(no tabs)".to_string()))?
    };
    let resolved_tab_id = tab.tab_id.clone();

    // Generate panel ID if empty
    if panel.id.is_empty() {
        panel.id = ider::generate();
    }

    // Check for duplicate panel ID
    if tab.panels.iter().any(|p| p.id == panel.id) {
        return Err(DashboardError::PanelAlreadyExists(
            panel.id.clone(),
            resolved_tab_id,
        ));
    }

    // Auto-compute layout if caller didn't provide one (or provided all zeros)
    match &mut panel.layout {
        None => {
            panel.layout = Some(compute_panel_layout(&tab.panels, None, None));
        }
        Some(layout) if layout.x == 0 && layout.y == 0 && layout.w == 0 && layout.h == 0 => {
            // All-zero layout means the caller wants auto-placement
            panel.layout = Some(compute_panel_layout(&tab.panels, None, None));
        }
        Some(layout) if layout.x == 0 && layout.y == 0 => {
            // Position is (0,0) — auto-compute, but respect explicit w/h
            let override_w = if layout.w > 0 { Some(layout.w) } else { None };
            let override_h = if layout.h > 0 { Some(layout.h) } else { None };
            panel.layout = Some(compute_panel_layout(&tab.panels, override_w, override_h));
        }
        Some(layout) if layout.i == 0 => {
            // Explicit position but missing i — assign next available
            let max_i = tab
                .panels
                .iter()
                .map(|p| p.layout.as_ref().map_or(0, |l| l.i))
                .max()
                .unwrap_or(0);
            layout.i = max_i + 1;
        }
        Some(_) => {}
    }

    tab.panels.push(panel.clone());
    Ok((panel, resolved_tab_id))
}

/// Updates a single panel in an existing dashboard by panel ID.
///
/// Preserves the existing layout if the incoming panel's layout is all zeros.
/// Returns the updated panel, the new dashboard hash, and the resolved tab ID.
#[tracing::instrument(skip(panel))]
pub async fn update_panel_in_dashboard(
    org_id: &str,
    dashboard_id: &str,
    folder_id: &str,
    panel_id: &str,
    hash: &str,
    tab_id: Option<&str>,
    panel: v8::Panel,
) -> Result<(v8::Panel, String, String), DashboardError> {
    let mut dashboard = table::dashboards::get_from_folder_primary(org_id, folder_id, dashboard_id)
        .await?
        .ok_or(DashboardError::DashboardNotFound)?;
    let (panel, resolved_tab_id) = replace_panel(&mut dashboard, panel_id, tab_id, panel)?;

    let saved = put(
        org_id,
        dashboard_id,
        folder_id,
        None,
        dashboard,
        Some(hash),
        false,
    )
    .await?;
    let new_hash = saved.hash.clone();

    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        let _ = o2_enterprise::enterprise::super_cluster::queue::dashboards_put(
            org_id, folder_id, saved,
        )
        .await;
    }

    Ok((panel, new_hash, resolved_tab_id))
}

/// Replaces a panel as [`update_panel_in_dashboard`] stores it; returns it and its tab ID.
pub fn replace_panel(
    dashboard: &mut Dashboard,
    panel_id: &str,
    tab_id: Option<&str>,
    mut panel: v8::Panel,
) -> Result<(v8::Panel, String), DashboardError> {
    let v8_dash = dashboard
        .v8
        .as_mut()
        .ok_or(DashboardError::PanelUnsupportedVersion)?;

    // Resolve tab
    let tab = if let Some(tid) = tab_id {
        v8_dash
            .tabs
            .iter_mut()
            .find(|t| t.tab_id == tid)
            .ok_or_else(|| DashboardError::TabNotFound(tid.to_string()))?
    } else {
        v8_dash
            .tabs
            .first_mut()
            .ok_or_else(|| DashboardError::TabNotFound("(no tabs)".to_string()))?
    };
    let resolved_tab_id = tab.tab_id.clone();

    // Find existing panel
    let idx = tab
        .panels
        .iter()
        .position(|p| p.id == panel_id)
        .ok_or_else(|| DashboardError::PanelNotFound(panel_id.to_string()))?;

    // Preserve existing layout if incoming panel has no layout
    if panel.layout.is_none() {
        panel.layout = tab.panels[idx].layout.clone();
    }

    // URL param is authoritative for panel ID
    panel.id = panel_id.to_string();

    tab.panels[idx] = panel.clone();
    Ok((panel, resolved_tab_id))
}

/// The trimmed title a save stores, or the error it refuses an untitled dashboard with.
pub fn checked_title(dashboard: &Dashboard) -> Result<String, DashboardError> {
    dashboard
        .title()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .ok_or_else(|| DashboardError::PutMissingTitle)
}

/// Rejects a dashboard whose `annotationSources` exceeds [`v8::MAX_ANNOTATION_SOURCES`].
pub fn checked_annotation_sources_count(dashboard: &Dashboard) -> Result<(), DashboardError> {
    let count = dashboard
        .v8
        .as_ref()
        .and_then(|d| d.annotation_sources.as_ref())
        .map_or(0, Vec::len);
    if count > v8::MAX_ANNOTATION_SOURCES {
        return Err(DashboardError::TooManyAnnotationSources(
            v8::MAX_ANNOTATION_SOURCES,
        ));
    }
    Ok(())
}

/// Rejects an annotation source's structural problems and trims/writes back `id`/`name`/`title`.
pub fn checked_annotation_sources(dashboard: &mut Dashboard) -> Result<(), DashboardError> {
    let Some(sources) = dashboard
        .v8
        .as_mut()
        .and_then(|d| d.annotation_sources.as_mut())
    else {
        return Ok(());
    };
    let mut seen_ids = std::collections::HashSet::new();
    let mut seen_names = std::collections::HashSet::new();
    for source in sources.iter_mut() {
        source.id = source.id.trim().to_string();
        source.name = source.name.trim().to_string();
        source.title = source.title.trim().to_string();
        if source.id.is_empty() {
            return Err(DashboardError::InvalidAnnotationSource(
                "annotation source id is required".to_string(),
            ));
        }
        if !seen_ids.insert(source.id.clone()) {
            return Err(DashboardError::InvalidAnnotationSource(format!(
                "annotation source id {} is used more than once",
                source.id
            )));
        }
        if source.name.is_empty() {
            return Err(DashboardError::InvalidAnnotationSource(format!(
                "annotation source {}: name is required",
                source.id
            )));
        }
        if !seen_names.insert(source.name.to_lowercase()) {
            return Err(DashboardError::InvalidAnnotationSource(format!(
                "annotation source {}: name {} is used more than once",
                source.id, source.name
            )));
        }
        if source.title.is_empty() {
            return Err(DashboardError::InvalidAnnotationSource(format!(
                "annotation source {}: title is required",
                source.id
            )));
        }
        if source
            .color
            .as_deref()
            .is_some_and(|color| !is_valid_hex_color(color))
        {
            return Err(DashboardError::InvalidAnnotationSource(format!(
                "annotation source {}: color must be a 6-digit hex code",
                source.id
            )));
        }
        if source.mode == v8::AnnotationSourceMode::Sql
            && source.query.as_deref().unwrap_or("").trim().is_empty()
        {
            return Err(DashboardError::InvalidAnnotationSource(format!(
                "annotation source {}: query is required in sql mode",
                source.id
            )));
        }
        if source.mode == v8::AnnotationSourceMode::Builder && source.stream.trim().is_empty() {
            return Err(DashboardError::InvalidAnnotationSource(format!(
                "annotation source {}: stream is required in builder mode",
                source.id
            )));
        }
        if source.filters.filter_type != "group" {
            return Err(DashboardError::InvalidAnnotationSource(format!(
                "annotation source {}: filters must be a group",
                source.id
            )));
        }
        if let Some(operator) = first_invalid_operator(&source.filters.conditions) {
            return Err(DashboardError::InvalidAnnotationSource(format!(
                "annotation source {}: unsupported filter operator {operator}",
                source.id
            )));
        }
        if let Some(column) = first_invalid_column(&source.filters.conditions) {
            return Err(DashboardError::InvalidAnnotationSource(format!(
                "annotation source {}: invalid filter column {column}",
                source.id
            )));
        }
        if let Some(reason) = first_invalid_regex(&source.filters.conditions) {
            return Err(DashboardError::InvalidAnnotationSource(format!(
                "annotation source {}: {reason}",
                source.id
            )));
        }
    }
    Ok(())
}

/// A 6-digit hex color, `#` included, matching the only shape `ColorSwatchPicker`'s palette writes.
fn is_valid_hex_color(color: &str) -> bool {
    color.len() == 7 && color.starts_with('#') && color[1..].chars().all(|c| c.is_ascii_hexdigit())
}

/// The first unsupported filter operator in a condition subtree, if any.
fn first_invalid_operator(conditions: &[v8::AnnotationConditionItem]) -> Option<&str> {
    conditions.iter().find_map(|node| match node {
        v8::AnnotationConditionItem::Condition(leaf) => (!ANNOTATION_FILTER_OPERATORS
            .contains(&leaf.operator.as_str()))
        .then_some(leaf.operator.as_str()),
        v8::AnnotationConditionItem::Group { conditions, .. } => first_invalid_operator(conditions),
    })
}

/// Field names allow dots/hyphens/spaces; only chars that could escape quoting are banned.
fn is_valid_annotation_column(column: &str) -> bool {
    let name = column.strip_prefix('$').unwrap_or(column);
    !name.is_empty()
        && !name.contains('"')
        && !name.contains(';')
        && !name.contains("--")
        && !name.chars().any(|c| c.is_control())
}

/// The first leaf column that isn't a plain field identifier or a `$variable` reference, if any.
fn first_invalid_column(conditions: &[v8::AnnotationConditionItem]) -> Option<&str> {
    conditions.iter().find_map(|node| match node {
        v8::AnnotationConditionItem::Condition(leaf) => {
            (!is_valid_annotation_column(&leaf.column)).then_some(leaf.column.as_str())
        }
        v8::AnnotationConditionItem::Group { conditions, .. } => first_invalid_column(conditions),
    })
}

/// The first regex leaf whose pattern fails the shared alert check, as its error message.
fn first_invalid_regex(conditions: &[v8::AnnotationConditionItem]) -> Option<String> {
    conditions.iter().find_map(|node| match node {
        v8::AnnotationConditionItem::Condition(leaf) => {
            let operator = match leaf.operator.as_str() {
                "re_match" => Operator::ReMatch,
                "re_not_match" => Operator::ReNotMatch,
                _ => return None,
            };
            // A `$var` pattern is only known after substitution, so only its length is checked.
            if has_variable_reference(&leaf.value) {
                return (leaf.value.chars().count() > MAX_REGEX_PATTERN_LEN).then(|| {
                    format!(
                        "Condition on '{}': regex is longer than {MAX_REGEX_PATTERN_LEN} characters",
                        leaf.column
                    )
                });
            }
            validate_condition_value(
                &leaf.column,
                &operator,
                &serde_json::Value::String(leaf.value.clone()),
                leaf.case_insensitive.unwrap_or(false),
            )
            .err()
        }
        v8::AnnotationConditionItem::Group { conditions, .. } => first_invalid_regex(conditions),
    })
}

/// Whether `value` references a dashboard variable (`$name` or `${name}`).
fn has_variable_reference(value: &str) -> bool {
    value
        .split('$')
        .skip(1)
        .any(|rest| rest.starts_with(|c: char| c == '{' || c == '_' || c.is_alphabetic()))
}

/// Drops `panels` ids with no live panel, so a deleted panel can't leave a source pointed at it.
fn prune_annotation_source_panels(dashboard: &mut Dashboard) {
    let Some(v8_dash) = dashboard.v8.as_mut() else {
        return;
    };
    let live_panel_ids: std::collections::HashSet<&str> = v8_dash
        .tabs
        .iter()
        .flat_map(|tab| tab.panels.iter())
        .map(|panel| panel.id.as_str())
        .collect();
    let Some(sources) = v8_dash.annotation_sources.as_mut() else {
        return;
    };
    for source in sources.iter_mut() {
        if let Some(panels) = source.panels.as_mut() {
            panels.retain(|id| live_panel_ids.contains(id.as_str()));
        }
    }
}

/// Rejects an update whose hash is missing or does not match `existing`.
pub fn check_update_hash(existing: &Dashboard, hash: Option<&str>) -> Result<(), DashboardError> {
    let Some(Ok(hash_val)) = hash.map(|hash_str| hash_str.parse::<u64>()) else {
        return Err(DashboardError::UpdateMissingHash);
    };
    if hash_val.to_string() != existing.hash {
        return Err(DashboardError::UpdateConflictingHash);
    }
    Ok(())
}

/// Deletes a single panel from an existing dashboard by panel ID.
///
/// If `tab_id` is provided, searches only that tab. Otherwise searches all tabs.
/// Returns the new dashboard hash and the deleted panel ID.
#[tracing::instrument]
pub async fn delete_panel_from_dashboard(
    org_id: &str,
    dashboard_id: &str,
    folder_id: &str,
    panel_id: &str,
    hash: &str,
    tab_id: Option<&str>,
) -> Result<(String, String), DashboardError> {
    let mut dashboard = table::dashboards::get_from_folder_primary(org_id, folder_id, dashboard_id)
        .await?
        .ok_or(DashboardError::DashboardNotFound)?;
    let v8_dash = dashboard
        .v8
        .as_mut()
        .ok_or(DashboardError::PanelUnsupportedVersion)?;

    let mut found = false;

    if let Some(tid) = tab_id {
        let tab = v8_dash
            .tabs
            .iter_mut()
            .find(|t| t.tab_id == tid)
            .ok_or_else(|| DashboardError::TabNotFound(tid.to_string()))?;

        let before_len = tab.panels.len();
        tab.panels.retain(|p| p.id != panel_id);
        found = tab.panels.len() < before_len;
    } else {
        // Search all tabs
        for tab in &mut v8_dash.tabs {
            let before_len = tab.panels.len();
            tab.panels.retain(|p| p.id != panel_id);
            if tab.panels.len() < before_len {
                found = true;
                break;
            }
        }
    }

    if !found {
        return Err(DashboardError::PanelNotFound(panel_id.to_string()));
    }

    let saved = put(
        org_id,
        dashboard_id,
        folder_id,
        None,
        dashboard,
        Some(hash),
        false,
    )
    .await?;
    let new_hash = saved.hash.clone();

    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        let _ = o2_enterprise::enterprise::super_cluster::queue::dashboards_put(
            org_id, folder_id, saved,
        )
        .await;
    }

    Ok((new_hash, panel_id.to_string()))
}

/// Filters dashboards, returning only those that the user has permission to get.
#[cfg(not(feature = "enterprise"))]
async fn filter_permitted_dashboards(
    _org_id: &str,
    _user_id: &str,
    dashboards: Vec<(Folder, Dashboard)>,
    _folder_id: Option<String>,
) -> Result<Vec<(Folder, Dashboard)>, DashboardError> {
    Ok(dashboards)
}

/// Filters dashboards, returning only those that the user has permission to get.
#[cfg(feature = "enterprise")]
async fn filter_permitted_dashboards(
    org_id: &str,
    user_id: &str,
    dashboards: Vec<(Folder, Dashboard)>,
    folder_id: Option<String>,
) -> Result<Vec<(Folder, Dashboard)>, DashboardError> {
    // This function assumes the user already has `LIST` permission on the folder.
    // Otherwise, the user will not be able to see the folder in the first place.

    // So, we check for the `GET` permission on the folder.
    // If the user has `GET` permission on the folder, then they will be able to see the folder and
    // all its contents. This includes the dashboards inside the folder.

    use db::user::get as get_user;
    use o2_openfga::meta::mapping::OFGA_MODELS;

    use crate::auth::AuthExtractor;

    if let Some(folder_id) = folder_id {
        let user_role = match get_user(Some(org_id), user_id).await {
            Ok(Some(user)) => user.role,
            _ => return Err(DashboardError::UserNotFound),
        };
        let permitted = crate::authz::try_check_permissions(
            user_id,
            AuthExtractor {
                org_id: org_id.to_string(),
                o2_type: format!("{}:{folder_id}", OFGA_MODELS.get("folders").unwrap().key),
                method: "GET".to_string(),
                bypass_check: false,
                parent_id: "".to_string(),
                use_all_org: false,
                use_self_context: false,
                use_self_parent: true,
                auth: "".to_string(), // We don't need to pass the auth token here.
                feature: None,
            },
            user_role,
            false,
        )
        .await
        .map_err(DashboardError::AuthzUnavailable)?;
        if permitted {
            // The user has `GET` permission on the folder.
            // So, they will be able to see all the dashboards inside the folder.
            return Ok(dashboards);
        }
    }

    // We also check for the `GET_INDIVIDUAL_FROM_ROLE` permission on the dashboards.
    // If the user has `GET_INDIVIDUAL_FROM_ROLE` permission on a dashboard, then they will be able
    // to see the dashboard. This is used to check if the user has permission to see a specific
    // dashboard.

    let permitted_objects = crate::authz::list_objects_for_user(
        org_id,
        user_id,
        "GET_INDIVIDUAL_FROM_ROLE",
        "dashboard",
    )
    .await
    .map_err(|e| match crate::authz::unavailable::list_unavailable(&e) {
        Some(outage) => DashboardError::AuthzUnavailable(outage),
        None => DashboardError::ListPermittedDashboardsError(e),
    })?;

    let permitted_dashboards = dashboards
        .into_iter()
        .filter(|(f, d)| is_dashboard_permitted(org_id, f, d, permitted_objects.as_deref()))
        .collect();
    Ok(permitted_dashboards)
}

/// Whether `dashboard` passes the individual grants in `permitted`; `None` means no filtering.
pub(crate) fn is_dashboard_permitted(
    org_id: &str,
    folder: &Folder,
    dashboard: &Dashboard,
    permitted: Option<&[String]>,
) -> bool {
    let Some(dashboard_id) = dashboard.dashboard_id() else {
        return false;
    };
    permitted.is_none_or(|permitted| {
        permitted.contains(&format!("dashboard:{}/{dashboard_id}", folder.folder_id))
            || permitted.contains(&format!("dashboard:{dashboard_id}"))
            || permitted.contains(&format!("dashboard:_all_{org_id}"))
    })
}

#[cfg(test)]
mod tests {
    use config::meta::dashboards::v8;

    use super::*;

    #[tokio::test]
    async fn org_deletion_clears_an_orphan_home_pin_without_dashboard_rows() {
        use config::meta::system_settings::SystemSetting;

        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs ZO_META_STORE");
            return;
        }
        infra::db_init().await.unwrap();
        table::migrate().await.unwrap();
        let org = format!("home_pin_teardown_{}", config::utils::time::now_micros());
        system_settings::set(&SystemSetting::new_org(
            &org,
            HOME_DASHBOARD_SETTING_KEY,
            serde_json::json!({"dashboardId": "missing", "folderId": "missing"}),
        ))
        .await
        .unwrap();
        delete_by_org(&org).await.unwrap();
        assert!(
            system_settings::get(
                &SettingScope::Org,
                Some(&org),
                None,
                HOME_DASHBOARD_SETTING_KEY
            )
            .await
            .unwrap()
            .is_none()
        );
        delete_by_org(&org).await.unwrap();
    }

    fn make_panel(i: i64, x: i64, y: i64, w: i64, h: i64) -> v8::Panel {
        let mut p: v8::Panel = serde_json::from_str(
            r#"{"id":"","type":"bar","title":"","description":"","config":{"show_legends":false,"legends_position":null},"queries":[]}"#
        ).unwrap();
        p.id = format!("p{i}");
        p.layout = Some(v8::Layout { x, y, w, h, i });
        p
    }

    #[test]
    fn test_compute_panel_layout_empty_panels() {
        let layout = compute_panel_layout(&[], None, None);
        assert_eq!(layout.x, 0);
        assert_eq!(layout.y, 0);
        assert_eq!(layout.w, 96);
        assert_eq!(layout.h, 18);
        assert_eq!(layout.i, 1);
    }

    #[test]
    fn test_compute_panel_layout_custom_size_empty() {
        let layout = compute_panel_layout(&[], Some(48), Some(10));
        assert_eq!(layout.w, 48);
        assert_eq!(layout.h, 10);
    }

    #[test]
    fn test_compute_panel_layout_places_below_when_no_room() {
        // Panel at x=0, y=0, w=192 — takes full row width
        let panels = vec![make_panel(1, 0, 0, 192, 18)];
        let layout = compute_panel_layout(&panels, None, None);
        // No room to the right, should place below (y = 0 + 18 = 18)
        assert_eq!(layout.y, 18);
        assert_eq!(layout.x, 0);
        assert_eq!(layout.i, 2);
    }

    #[test]
    fn test_compute_panel_layout_places_right_when_room() {
        // Panel at x=0, y=0, w=96 — leaves room on the right
        let panels = vec![make_panel(1, 0, 0, 96, 18)];
        let layout = compute_panel_layout(&panels, Some(96), None);
        // Room to the right: x = 96, y = 0
        assert_eq!(layout.x, 96);
        assert_eq!(layout.y, 0);
        assert_eq!(layout.i, 2);
    }

    #[test]
    fn home_pin_move_target_updates_when_pin_matches_and_folder_changed() {
        let v = serde_json::json!({ "dashboardId": "abc", "folderId": "B", "label": "X" });
        assert_eq!(home_pin_move_target(&v, "abc", "A"), Some("A".to_string()));
    }

    #[test]
    fn home_pin_move_target_none_when_folder_unchanged() {
        let v = serde_json::json!({ "dashboardId": "abc", "folderId": "A", "label": "X" });
        assert_eq!(home_pin_move_target(&v, "abc", "A"), None);
    }

    #[test]
    fn home_pin_move_target_none_when_different_dashboard() {
        let v = serde_json::json!({ "dashboardId": "other", "folderId": "B", "label": "X" });
        assert_eq!(home_pin_move_target(&v, "abc", "A"), None);
    }

    #[test]
    fn home_pin_should_clear_true_when_pin_matches() {
        let v = serde_json::json!({ "dashboardId": "abc", "folderId": "B", "label": "X" });
        assert!(home_pin_should_clear(&v, "abc"));
    }

    #[test]
    fn home_pin_should_clear_false_when_pin_differs() {
        let v = serde_json::json!({ "dashboardId": "other", "folderId": "B", "label": "X" });
        assert!(!home_pin_should_clear(&v, "abc"));
    }

    #[test]
    fn home_pin_handles_malformed_value_gracefully() {
        let v = serde_json::json!("not-an-object");
        assert_eq!(home_pin_move_target(&v, "abc", "A"), None);
        assert!(!home_pin_should_clear(&v, "abc"));
    }

    #[test]
    fn get_query_variables_skips_custom_query_and_empty_stream() {
        let dash: v8::Dashboard = serde_json::from_value(serde_json::json!({
            "version": 8,
            "title": "t",
            "description": "",
            "variables": {"list": [
                {"type": "query_values", "name": "a", "label": "a",
                 "query_data": {"stream_type": "logs", "stream": "default", "field": "host"}},
                {"type": "query_values", "name": "b", "label": "b",
                 "query_data": {"stream_type": "logs", "stream": "default", "field": "pod",
                                "query": "SELECT 1 AS v", "value_field": "v"}},
                {"type": "query_values", "name": "e", "label": "e",
                 "query_data": {"stream_type": "logs", "stream": "other", "field": "pod",
                                "query": "  "}},
                {"type": "query_values", "name": "c", "label": "c",
                 "query_data": {"stream_type": "logs", "stream": "", "field": ""}},
                {"type": "query_values", "name": "d", "label": "d",
                 "query_data": {"stream_type": "metrics", "stream": "up", "field": "job",
                                "query_type": "promql"}}
            ]}
        }))
        .unwrap();
        let dashboard: Dashboard = dash.into();
        let map = get_query_variables(Some(&dashboard));
        assert_eq!(map.len(), 3);
        assert_eq!(
            map.get(&("other".to_string(), StreamType::Logs)),
            Some(&vec!["pod".to_string()])
        );
        assert_eq!(
            map.get(&("default".to_string(), StreamType::Logs)),
            Some(&vec!["host".to_string()])
        );
        assert_eq!(
            map.get(&("up".to_string(), StreamType::Metrics)),
            Some(&vec!["job".to_string()])
        );
    }

    fn dashboard_with_sources(count: usize) -> Dashboard {
        let sources = (0..count)
            .map(|i| v8::AnnotationSource {
                id: format!("s{i}"),
                ..Default::default()
            })
            .collect();
        let mut dashboard = v8::Dashboard::default();
        dashboard.annotation_sources = Some(sources);
        dashboard.into()
    }

    #[test]
    fn checked_annotation_sources_count_allows_up_to_the_cap() {
        assert!(
            checked_annotation_sources_count(&dashboard_with_sources(v8::MAX_ANNOTATION_SOURCES))
                .is_ok()
        );
    }

    #[test]
    fn checked_annotation_sources_count_rejects_one_over_the_cap() {
        let result = checked_annotation_sources_count(&dashboard_with_sources(
            v8::MAX_ANNOTATION_SOURCES + 1,
        ));
        assert!(matches!(
            result,
            Err(DashboardError::TooManyAnnotationSources(max)) if max == v8::MAX_ANNOTATION_SOURCES
        ));
    }

    #[test]
    fn checked_annotation_sources_count_allows_none() {
        let dashboard: Dashboard = v8::Dashboard::default().into();
        assert!(checked_annotation_sources_count(&dashboard).is_ok());
    }

    fn valid_source(id: &str) -> v8::AnnotationSource {
        v8::AnnotationSource {
            id: id.to_string(),
            name: format!("{id} name"),
            title: format!("{id} title"),
            stream: "logs".to_string(),
            ..Default::default()
        }
    }

    fn dashboard_from_sources(sources: Vec<v8::AnnotationSource>) -> Dashboard {
        let mut dashboard = v8::Dashboard::default();
        dashboard.annotation_sources = Some(sources);
        dashboard.into()
    }

    #[test]
    fn checked_annotation_sources_allows_a_valid_source() {
        let mut dashboard = dashboard_from_sources(vec![valid_source("s1")]);
        assert!(checked_annotation_sources(&mut dashboard).is_ok());
    }

    #[test]
    fn checked_annotation_sources_allows_none() {
        let mut dashboard: Dashboard = v8::Dashboard::default().into();
        assert!(checked_annotation_sources(&mut dashboard).is_ok());
    }

    #[test]
    fn checked_annotation_sources_rejects_blank_id() {
        let mut source = valid_source("s1");
        source.id = "  ".to_string();
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(matches!(
            checked_annotation_sources(&mut dashboard),
            Err(DashboardError::InvalidAnnotationSource(_))
        ));
    }

    #[test]
    fn checked_annotation_sources_rejects_blank_name() {
        let mut source = valid_source("s1");
        source.name = String::new();
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(matches!(
            checked_annotation_sources(&mut dashboard),
            Err(DashboardError::InvalidAnnotationSource(msg)) if msg.contains("name")
        ));
    }

    #[test]
    fn checked_annotation_sources_rejects_blank_title() {
        let mut source = valid_source("s1");
        source.title = String::new();
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(matches!(
            checked_annotation_sources(&mut dashboard),
            Err(DashboardError::InvalidAnnotationSource(msg)) if msg.contains("title")
        ));
    }

    #[test]
    fn checked_annotation_sources_allows_a_valid_hex_color() {
        let mut source = valid_source("s1");
        source.color = Some("#5b8ef0".to_string());
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(checked_annotation_sources(&mut dashboard).is_ok());
    }

    #[test]
    fn checked_annotation_sources_rejects_an_invalid_hex_color() {
        let mut source = valid_source("s1");
        source.color = Some("red".to_string());
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(matches!(
            checked_annotation_sources(&mut dashboard),
            Err(DashboardError::InvalidAnnotationSource(msg)) if msg.contains("color")
        ));
    }

    #[test]
    fn checked_annotation_sources_rejects_duplicate_ids() {
        let mut dashboard = dashboard_from_sources(vec![valid_source("dup"), valid_source("dup")]);
        assert!(matches!(
            checked_annotation_sources(&mut dashboard),
            Err(DashboardError::InvalidAnnotationSource(msg)) if msg.contains("dup")
        ));
    }

    #[test]
    fn checked_annotation_sources_rejects_duplicate_names_case_insensitively() {
        let mut second = valid_source("s2");
        second.name = "DEPLOYS".to_string();
        let mut first = valid_source("s1");
        first.name = "deploys".to_string();
        let mut dashboard = dashboard_from_sources(vec![first, second]);
        assert!(matches!(
            checked_annotation_sources(&mut dashboard),
            Err(DashboardError::InvalidAnnotationSource(msg)) if msg.contains("is used more than once")
        ));
    }

    #[test]
    fn checked_annotation_sources_rejects_sql_mode_without_query() {
        let mut source = valid_source("s1");
        source.mode = v8::AnnotationSourceMode::Sql;
        source.query = None;
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(matches!(
            checked_annotation_sources(&mut dashboard),
            Err(DashboardError::InvalidAnnotationSource(msg)) if msg.contains("sql mode")
        ));
    }

    #[test]
    fn checked_annotation_sources_allows_sql_mode_with_query() {
        let mut source = valid_source("s1");
        source.mode = v8::AnnotationSourceMode::Sql;
        source.query = Some("SELECT * FROM t".to_string());
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(checked_annotation_sources(&mut dashboard).is_ok());
    }

    #[test]
    fn checked_annotation_sources_rejects_builder_mode_without_stream() {
        let mut source = valid_source("s1");
        source.mode = v8::AnnotationSourceMode::Builder;
        source.stream = String::new();
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(matches!(
            checked_annotation_sources(&mut dashboard),
            Err(DashboardError::InvalidAnnotationSource(msg)) if msg.contains("builder mode")
        ));
    }

    #[test]
    fn checked_annotation_sources_allows_builder_mode_with_stream() {
        let mut source = valid_source("s1");
        source.mode = v8::AnnotationSourceMode::Builder;
        source.stream = "logs".to_string();
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(checked_annotation_sources(&mut dashboard).is_ok());
    }

    #[test]
    fn checked_annotation_sources_rejects_unsupported_operator_in_nested_group() {
        let mut source = valid_source("s1");
        source.filters = v8::AnnotationConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: v8::AnnotationLogicalOperator::And,
            conditions: vec![v8::AnnotationConditionItem::Group {
                logical_operator: v8::AnnotationLogicalOperator::Or,
                conditions: vec![v8::AnnotationConditionItem::Condition(
                    v8::AnnotationConditionLeaf {
                        column: "col".to_string(),
                        operator: "bogus".to_string(),
                        value: "x".to_string(),
                        case_insensitive: None,
                        logical_operator: v8::AnnotationLogicalOperator::And,
                    },
                )],
            }],
        };
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(matches!(
            checked_annotation_sources(&mut dashboard),
            Err(DashboardError::InvalidAnnotationSource(msg)) if msg.contains("bogus")
        ));
    }

    fn single_condition_leaf(column: &str) -> v8::AnnotationConditionItem {
        v8::AnnotationConditionItem::Condition(v8::AnnotationConditionLeaf {
            column: column.to_string(),
            operator: "=".to_string(),
            value: "x".to_string(),
            case_insensitive: None,
            logical_operator: v8::AnnotationLogicalOperator::And,
        })
    }

    #[test]
    fn checked_annotation_sources_accepts_the_filter_builder_operators() {
        for operator in [
            "in",
            "not_in",
            "starts_with",
            "ends_with",
            "re_match",
            "re_not_match",
            "contains",
            "not_contains",
        ] {
            let mut source = valid_source("s1");
            let mut leaf = single_condition_leaf("col");
            if let v8::AnnotationConditionItem::Condition(ref mut c) = leaf {
                c.operator = operator.to_string();
                c.case_insensitive = Some(true);
            }
            source.filters.conditions = vec![leaf];
            let mut dashboard = dashboard_from_sources(vec![source]);
            assert!(
                checked_annotation_sources(&mut dashboard).is_ok(),
                "{operator} must be accepted"
            );
        }
    }

    fn dashboard_with_regex_leaf(operator: &str, value: &str) -> Dashboard {
        let mut source = valid_source("s1");
        let mut leaf = single_condition_leaf("col");
        if let v8::AnnotationConditionItem::Condition(ref mut c) = leaf {
            c.operator = operator.to_string();
            c.value = value.to_string();
        }
        source.filters.conditions = vec![v8::AnnotationConditionItem::Group {
            logical_operator: v8::AnnotationLogicalOperator::And,
            conditions: vec![leaf],
        }];
        dashboard_from_sources(vec![source])
    }

    #[test]
    fn checked_annotation_sources_rejects_an_invalid_regex() {
        for operator in ["re_match", "re_not_match"] {
            let mut dashboard = dashboard_with_regex_leaf(operator, "a(");
            assert!(matches!(
                checked_annotation_sources(&mut dashboard),
                Err(DashboardError::InvalidAnnotationSource(msg)) if msg.contains("invalid regex")
            ));
        }
    }

    #[test]
    fn checked_annotation_sources_rejects_a_regex_over_the_length_limit() {
        let long = "é".repeat(MAX_REGEX_PATTERN_LEN + 1);
        let mut dashboard = dashboard_with_regex_leaf("re_match", &long);
        assert!(matches!(
            checked_annotation_sources(&mut dashboard),
            Err(DashboardError::InvalidAnnotationSource(msg)) if msg.contains("characters")
        ));
        let at_limit = "é".repeat(MAX_REGEX_PATTERN_LEN);
        let mut dashboard = dashboard_with_regex_leaf("re_match", &at_limit);
        assert!(checked_annotation_sources(&mut dashboard).is_ok());
    }

    #[test]
    fn checked_annotation_sources_allows_a_valid_or_variable_regex() {
        for value in ["^api-[0-9]+$", "${service}", "^$service-.*", "err$"] {
            let mut dashboard = dashboard_with_regex_leaf("re_match", value);
            assert!(
                checked_annotation_sources(&mut dashboard).is_ok(),
                "{value} must be accepted"
            );
        }
        let long_var = format!("$svc{}", "a".repeat(MAX_REGEX_PATTERN_LEN));
        let mut dashboard = dashboard_with_regex_leaf("re_match", &long_var);
        assert!(checked_annotation_sources(&mut dashboard).is_err());
    }

    #[test]
    fn checked_annotation_sources_does_not_compile_non_regex_values() {
        let mut dashboard = dashboard_with_regex_leaf("contains", "a(");
        assert!(checked_annotation_sources(&mut dashboard).is_ok());
    }

    #[test]
    fn annotation_leaf_without_case_insensitive_round_trips_unchanged() {
        let json =
            r#"{"column":"level","operator":"Contains","value":"err","logicalOperator":"AND"}"#;
        let leaf: v8::AnnotationConditionLeaf = serde_json::from_str(json).unwrap();
        assert_eq!(leaf.case_insensitive, None);
        assert_eq!(serde_json::to_string(&leaf).unwrap(), json);

        use std::hash::{Hash, Hasher};
        let mut actual = std::hash::DefaultHasher::new();
        leaf.hash(&mut actual);
        let mut derived = std::hash::DefaultHasher::new();
        "level".to_string().hash(&mut derived);
        "Contains".to_string().hash(&mut derived);
        "err".to_string().hash(&mut derived);
        v8::AnnotationLogicalOperator::And.hash(&mut derived);
        assert_eq!(actual.finish(), derived.finish());
    }

    #[test]
    fn checked_annotation_sources_rejects_a_column_that_is_not_a_plain_identifier() {
        let mut source = valid_source("s1");
        source.filters.conditions = vec![single_condition_leaf("x = 1 OR 1=1 --")];
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(matches!(
            checked_annotation_sources(&mut dashboard),
            Err(DashboardError::InvalidAnnotationSource(msg)) if msg.contains("invalid filter column")
        ));
    }

    #[test]
    fn checked_annotation_sources_allows_a_dollar_variable_column() {
        let mut source = valid_source("s1");
        source.filters.conditions = vec![single_condition_leaf("$env")];
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(checked_annotation_sources(&mut dashboard).is_ok());
    }

    #[test]
    fn checked_annotation_sources_allows_a_dotted_field_name() {
        let mut source = valid_source("s1");
        source.filters.conditions = vec![single_condition_leaf("k8s.namespace")];
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(checked_annotation_sources(&mut dashboard).is_ok());
    }

    #[test]
    fn checked_annotation_sources_allows_a_hyphenated_field_name() {
        let mut source = valid_source("s1");
        source.filters.conditions = vec![single_condition_leaf("service-name")];
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(checked_annotation_sources(&mut dashboard).is_ok());
    }

    #[test]
    fn checked_annotation_sources_rejects_a_double_quote_in_the_column() {
        let mut source = valid_source("s1");
        source.filters.conditions = vec![single_condition_leaf("a\"b")];
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(matches!(
            checked_annotation_sources(&mut dashboard),
            Err(DashboardError::InvalidAnnotationSource(msg)) if msg.contains("invalid filter column")
        ));
    }

    #[test]
    fn checked_annotation_sources_rejects_a_semicolon_in_the_column() {
        let mut source = valid_source("s1");
        source.filters.conditions = vec![single_condition_leaf("a;b")];
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(matches!(
            checked_annotation_sources(&mut dashboard),
            Err(DashboardError::InvalidAnnotationSource(msg)) if msg.contains("invalid filter column")
        ));
    }

    #[test]
    fn checked_annotation_sources_rejects_a_newline_in_the_column() {
        let mut source = valid_source("s1");
        source.filters.conditions = vec![single_condition_leaf("a\nb")];
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(matches!(
            checked_annotation_sources(&mut dashboard),
            Err(DashboardError::InvalidAnnotationSource(msg)) if msg.contains("invalid filter column")
        ));
    }

    #[test]
    fn checked_annotation_sources_rejects_a_non_group_filter_type() {
        let mut source = valid_source("s1");
        source.filters.filter_type = "condition".to_string();
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(matches!(
            checked_annotation_sources(&mut dashboard),
            Err(DashboardError::InvalidAnnotationSource(msg)) if msg.contains("filters must be a group")
        ));
    }

    #[test]
    fn checked_annotation_sources_trims_id_name_and_title_before_storing() {
        let mut source = valid_source("s1");
        source.id = "  s1  ".to_string();
        source.name = "  Deploys  ".to_string();
        source.title = "  {service}  ".to_string();
        let mut dashboard = dashboard_from_sources(vec![source]);
        assert!(checked_annotation_sources(&mut dashboard).is_ok());
        let saved = &dashboard
            .v8
            .as_ref()
            .unwrap()
            .annotation_sources
            .as_ref()
            .unwrap()[0];
        assert_eq!(saved.id, "s1");
        assert_eq!(saved.name, "Deploys");
        assert_eq!(saved.title, "{service}");
    }

    #[test]
    fn prune_annotation_source_panels_drops_ids_with_no_live_panel() {
        let mut v8_dashboard = v8::Dashboard::default();
        v8_dashboard.tabs = vec![v8::Tab {
            tab_id: "t1".to_string(),
            name: "Tab 1".to_string(),
            panels: vec![make_panel(1, 0, 0, 96, 18)],
        }];
        let mut source = valid_source("s1");
        source.panels = Some(vec!["p1".to_string(), "stale".to_string()]);
        v8_dashboard.annotation_sources = Some(vec![source]);
        let mut dashboard: Dashboard = v8_dashboard.into();

        prune_annotation_source_panels(&mut dashboard);

        let sources = dashboard
            .v8
            .as_ref()
            .unwrap()
            .annotation_sources
            .as_ref()
            .unwrap();
        assert_eq!(sources[0].panels, Some(vec!["p1".to_string()]));
    }

    #[test]
    fn prune_annotation_source_panels_leaves_an_unset_panels_list_untouched() {
        let mut dashboard = dashboard_from_sources(vec![valid_source("s1")]);

        prune_annotation_source_panels(&mut dashboard);

        let sources = dashboard
            .v8
            .as_ref()
            .unwrap()
            .annotation_sources
            .as_ref()
            .unwrap();
        assert_eq!(sources[0].panels, None);
    }

    #[test]
    fn put_mode_updates_a_read_row_guarded_by_its_stamp_and_creates_only_when_asked() {
        let mut existing: Dashboard = v8::Dashboard::default().into();
        existing.updated_at = 42;
        let hash = existing.hash.clone();
        assert_eq!(
            put_mode(Some(&existing), Some(&hash), false).unwrap(),
            PutMode::Update {
                expected_updated_at: 42
            }
        );
        assert!(matches!(
            put_mode(Some(&existing), Some("1"), false),
            Err(DashboardError::UpdateConflictingHash)
        ));
        assert_eq!(put_mode(None, None, true).unwrap(), PutMode::Create);
        assert!(matches!(
            put_mode(None, Some(&hash), false),
            Err(DashboardError::DashboardNotFound)
        ));
    }

    #[test]
    fn a_lost_conditional_write_answers_409_and_a_vanished_row_404() {
        assert!(matches!(
            put_error(PutDashboardError::Conflict.into(), false),
            DashboardError::UpdateConflictingHash
        ));
        assert!(matches!(
            put_error(PutDashboardError::NotFound.into(), false),
            DashboardError::DashboardNotFound
        ));
        assert!(matches!(
            put_error(PutDashboardError::FolderDoesNotExist.into(), false),
            DashboardError::InfraError(_)
        ));
    }

    #[test]
    fn a_move_whose_destination_folder_vanished_answers_404() {
        assert!(matches!(
            put_error(PutDashboardError::FolderDoesNotExist.into(), true),
            DashboardError::MoveDestinationFolderNotFound
        ));
    }

    #[test]
    fn a_repeated_id_in_a_bulk_move_is_moved_once() {
        let ids = ["d1", "d2", "d1"].map(String::from);
        assert_eq!(distinct_ids(&ids), ["d1", "d2"]);
    }
}
