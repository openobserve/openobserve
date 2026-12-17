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

use std::{collections::HashSet, str::FromStr, sync::Arc};

use common::infra::config::{ALERTS, STREAM_ALERTS};
use config::{
    meta::{
        alerts::{
            FrequencyType,
            alert::{Alert, ListAlertsParams, is_siem_detection},
        },
        folder::{DEFAULT_FOLDER, Folder},
        stream::StreamType,
    },
    utils::time::now_micros,
};
#[cfg(feature = "enterprise")]
use infra::table::workflows::WorkflowTriggerEntity;
use infra::{
    db::{get_orm_client_ro, get_orm_client_rw},
    table::alerts as table,
};
use sea_orm::{ConnectionTrait, TransactionTrait};
use svix_ksuid::Ksuid;

#[cfg(feature = "enterprise")]
use crate::workflows::{AssociationDeleteEvent, WorkflowTriggerType};
use crate::{self as db};

/// Gets the alert and its parent folder.
pub async fn get_by_id<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: Ksuid,
) -> Result<Option<(Folder, Alert)>, infra::errors::Error> {
    if let Some(alert_folder) = ALERTS
        .read()
        .await
        .get(&cache_alert_key(org_id, &scheduler_key(Some(alert_id))))
    {
        return Ok(Some((
            alert_folder.0.clone(),
            Alert::clone(&alert_folder.1),
        )));
    }
    let folder_and_alert = table::get_by_id(conn, org_id, alert_id).await?;
    Ok(folder_and_alert)
}

pub async fn get_by_name(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    name: &str,
) -> Result<Option<Alert>, infra::errors::Error> {
    let alert = get_by_name_with_folder(org_id, stream_type, stream_name, name).await?;
    Ok(alert.map(|(_f, a)| a))
}

/// [get_by_name] with the alert's parent folder, read from the table.
pub async fn get_by_name_with_folder(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    name: &str,
) -> Result<Option<(Folder, Alert)>, infra::errors::Error> {
    let client = get_orm_client_ro().await;
    table::get_by_name(client, org_id, "default", stream_type, stream_name, name).await
}

pub async fn set(org_id: &str, alert: Alert, create: bool) -> Result<Alert, infra::errors::Error> {
    let client = get_orm_client_rw().await;
    match table::put(client, org_id, "default", alert).await {
        Ok(alert) => {
            infra::coordinator::alerts::emit_put_event(org_id, &alert, None).await?;
            #[cfg(feature = "enterprise")]
            if create {
                super_cluster::emit_create_event(org_id, "default", alert.clone()).await?;
            } else {
                super_cluster::emit_update_event(org_id, None, alert.clone()).await?;
            }

            let schedule_key = scheduler_key(alert.id);
            let next_run_at = if alert.trigger_condition.frequency_type == FrequencyType::Cron {
                match alert.trigger_condition.get_next_trigger_time(
                    true,
                    alert.tz_offset,
                    false,
                    None,
                ) {
                    Ok(t) => t,
                    Err(e) => {
                        log::error!(
                            "Failed to compute next trigger time for alert {schedule_key}: org_id: {org_id}, error: {e}"
                        );
                        now_micros()
                    }
                }
            } else {
                now_micros()
            };
            // Get the trigger from scheduler
            let mut trigger = db::scheduler::Trigger {
                org: org_id.to_string(),
                module_key: schedule_key.clone(),
                next_run_at,
                is_realtime: alert.is_real_time,
                is_silenced: false,
                ..Default::default()
            };

            if create {
                match db::scheduler::push(trigger).await {
                    Ok(_) => Ok(alert),
                    Err(e) => {
                        log::error!(
                            "Failed to save trigger for alert {schedule_key}: org_id: {org_id}, error: {e}"
                        );
                        Err(e)
                    }
                }
            } else {
                match db::scheduler::get(org_id, db::scheduler::TriggerModule::Alert, &schedule_key)
                    .await
                {
                    Ok(job) => {
                        trigger.data = job.data;
                        trigger.start_time = job.start_time;
                        match db::scheduler::update_trigger(trigger, false, "").await {
                            Ok(_) => Ok(alert),
                            Err(e) => {
                                log::error!(
                                    "Failed to update trigger for alert {schedule_key}: org_id: {org_id}, error: {e}"
                                );
                                Ok(alert)
                            }
                        }
                    }
                    Err(_) => match db::scheduler::push(trigger).await {
                        Ok(_) => Ok(alert),
                        Err(e) => {
                            log::error!(
                                "Failed to save trigger for alert {schedule_key}: org_id: {org_id}, error: {e}"
                            );
                            Ok(alert)
                        }
                    },
                }
            }
        }
        Err(e) => Err(e),
    }
}

pub async fn set_without_updating_trigger(org_id: &str, alert: Alert) -> Result<(), anyhow::Error> {
    let Some(alert_id) = alert.id else {
        return Err(anyhow::anyhow!("Alert ID is required"));
    };
    let client = get_orm_client_rw().await;
    let Some((_f, _)) = table::get_by_id(client, org_id, alert_id).await? else {
        return Err(anyhow::anyhow!("Alert not found"));
    };
    let alert = table::update(client, org_id, None, alert).await?;
    infra::coordinator::alerts::emit_put_event(org_id, &alert, None).await?;
    #[cfg(feature = "enterprise")]
    if alert.id.is_some() {
        super_cluster::emit_update_event(org_id, None, alert.clone()).await?;
    } else {
        super_cluster::emit_create_event(org_id, &_f.folder_id, alert.clone()).await?;
    }
    Ok(())
}

pub async fn create<C: TransactionTrait>(
    conn: &C,
    org_id: &str,
    folder_id: &str,
    alert: Alert,
    overwrite: bool,
) -> Result<Alert, infra::errors::Error> {
    create_stamped(conn, org_id, folder_id, alert, overwrite, None).await
}

/// [`create`] stamped as `table::CreateStamp` says.
pub async fn create_stamped<C: TransactionTrait>(
    conn: &C,
    org_id: &str,
    folder_id: &str,
    alert: Alert,
    use_given_id: bool,
    stamp: Option<table::CreateStamp>,
) -> Result<Alert, infra::errors::Error> {
    let alert = table::create_stamped(conn, org_id, folder_id, alert, use_given_id, stamp).await?;
    let schedule_key = scheduler_key(alert.id);

    infra::coordinator::alerts::emit_put_event(org_id, &alert, Some(folder_id.to_string())).await?;
    #[cfg(feature = "enterprise")]
    super_cluster::emit_create_event(org_id, folder_id, alert.clone()).await?;

    let next_run_at = if alert.trigger_condition.frequency_type == FrequencyType::Cron {
        match alert
            .trigger_condition
            .get_next_trigger_time(true, alert.tz_offset, false, None)
        {
            Ok(t) => t,
            Err(e) => {
                log::error!(
                    "Failed to compute next trigger time for alert {schedule_key}: org_id: {org_id}, error: {e}"
                );
                now_micros()
            }
        }
    } else {
        now_micros()
    };
    let trigger = db::scheduler::Trigger {
        org: org_id.to_string(),
        module_key: schedule_key.clone(),
        next_run_at,
        is_realtime: alert.is_real_time,
        is_silenced: false,
        ..Default::default()
    };

    let _ = db::scheduler::push(trigger).await.map_err(|e| {
        log::error!(
            "Failed to save trigger for alert {schedule_key}: org_id: {org_id}, error: {e}"
        );
        e
    });

    #[cfg(feature = "enterprise")]
    if let Some(ref id) = alert.id {
        let alert_id = id.to_string();
        for w in &alert.workflows {
            db::workflows::associate_workflow(
                org_id,
                w,
                &alert_id,
                WorkflowTriggerEntity::Alert.to_string(),
                WorkflowTriggerType::AlertFired.to_string(),
            )
            .await?;
        }
    }

    Ok(alert)
}

pub async fn update<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    folder_id: Option<&str>,
    alert: Alert,
) -> Result<Alert, infra::errors::Error> {
    let alert = table::update(conn, org_id, folder_id, alert).await?;
    announce_update(org_id, folder_id, alert).await
}

/// `table::update_where` and then the same announcements; None when the guard refused the write.
pub async fn update_where<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    folder_id: Option<&str>,
    alert: Alert,
    guard: Option<table::WriteGuard>,
) -> Result<Option<Alert>, infra::errors::Error> {
    match table::update_where(conn, org_id, folder_id, alert, guard).await? {
        Some(alert) => Ok(Some(announce_update(org_id, folder_id, alert).await?)),
        None => Ok(None),
    }
}

pub async fn delete_by_id<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: Ksuid,
) -> Result<(), infra::errors::Error> {
    delete_by_id_where(conn, org_id, alert_id, None)
        .await
        .map(|_| ())
}

/// With `written_us`, deletes only while the alert's `updated_at` holds it; false when it did not.
pub async fn delete_by_id_where<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: Ksuid,
    written_us: Option<i64>,
) -> Result<bool, infra::errors::Error> {
    let Some((_folder, _alert)) = table::get_by_id(conn, org_id, alert_id).await? else {
        return Ok(false);
    };
    let alert_id_str = alert_id.to_string();
    // The guarded row goes first, so a refused delete leaves its workflow links in place.
    if let Some(us) = written_us
        && !table::delete_by_id_where(conn, org_id, alert_id, us).await?
    {
        return Ok(false);
    }

    #[cfg(feature = "enterprise")]
    db::workflows::delete_workflow_association(AssociationDeleteEvent::Entity {
        org_id: org_id.to_string(),
        entity_id: alert_id_str.clone(),
    })
    .await?;

    if written_us.is_none() {
        table::delete_by_id(conn, org_id, alert_id).await?;
    }
    infra::coordinator::alerts::emit_delete_event(org_id, &alert_id_str).await?;
    #[cfg(feature = "enterprise")]
    super_cluster::emit_delete_event(
        org_id,
        _alert.stream_type,
        &_alert.stream_name,
        &_alert.name,
        alert_id,
    )
    .await?;

    if let Err(e) =
        db::scheduler::delete(org_id, db::scheduler::TriggerModule::Alert, &alert_id_str).await
    {
        log::error!("Failed to delete trigger: org_id: {org_id}, error: {e}");
        // A guarded caller retries by id through `forget_deleted`, so it must hear of the miss.
        if written_us.is_some() {
            return Err(e);
        }
    };
    Ok(true)
}

/// The by-id effects of a delete, for a row already gone: a retry after a crash finishes them.
pub async fn forget_deleted(org_id: &str, alert_id: Ksuid) -> Result<(), infra::errors::Error> {
    let alert_id_str = alert_id.to_string();
    #[cfg(feature = "enterprise")]
    db::workflows::delete_workflow_association(AssociationDeleteEvent::Entity {
        org_id: org_id.to_string(),
        entity_id: alert_id_str.clone(),
    })
    .await?;
    infra::coordinator::alerts::emit_delete_event(org_id, &alert_id_str).await?;
    db::scheduler::delete(org_id, db::scheduler::TriggerModule::Alert, &alert_id_str).await
}

pub async fn list(
    org_id: &str,
    stream_type: Option<StreamType>,
    stream_name: Option<&str>,
) -> Result<Vec<Alert>, infra::errors::Error> {
    let client = get_orm_client_ro().await;
    let alerts = table::list(
        client,
        default_folder_params(org_id, stream_type, stream_name),
    )
    .await?
    .into_iter()
    .map(|(_f, a)| a)
    .collect();
    Ok(alerts)
}

/// Like `list` but fails on an unreadable row, so a stream delete cannot leave its alert behind.
pub async fn list_fully_decoded(
    org_id: &str,
    stream_type: Option<StreamType>,
    stream_name: Option<&str>,
) -> Result<Vec<Alert>, infra::errors::Error> {
    let client = get_orm_client_ro().await;
    let params = default_folder_params(org_id, stream_type, stream_name);
    let alerts = table::list_fully_decoded(client, params)
        .await?
        .into_iter()
        .map(|(_f, a)| a)
        .collect();
    Ok(alerts)
}

/// Every alert of the org in every folder, failing on an unreadable row so teardown misses none.
pub async fn list_all_for_cleanup(org_id: &str) -> Result<Vec<Alert>, infra::errors::Error> {
    let client = get_orm_client_ro().await;
    let alerts = table::list_fully_decoded(client, ListAlertsParams::new(org_id))
        .await?
        .into_iter()
        .map(|(_f, a)| a)
        .collect();
    Ok(alerts)
}

pub async fn list_with_folders<C: ConnectionTrait>(
    conn: &C,
    params: ListAlertsParams,
) -> Result<Vec<(Folder, Alert)>, infra::errors::Error> {
    table::list(conn, params).await
}

/// Like `list_with_folders` but fails on an unreadable row; unreadable must not mean "unused".
pub async fn list_with_folders_fully_decoded<C: ConnectionTrait>(
    conn: &C,
    params: ListAlertsParams,
) -> Result<Vec<(Folder, Alert)>, infra::errors::Error> {
    table::list_fully_decoded(conn, params).await
}

pub async fn watch() -> Result<(), anyhow::Error> {
    infra::coordinator::alerts::watch_events(put_into_cache, delete_from_cache).await
}

pub async fn cache() -> Result<(), anyhow::Error> {
    let client = get_orm_client_rw().await;
    let orgs: HashSet<String> = infra::schema::STREAM_SCHEMAS
        .read()
        .await
        .keys()
        .filter(|key| key.contains('/'))
        .filter_map(|key| key.split('/').next().map(str::to_string))
        .collect();
    cache_orgs(client, orgs).await
}

pub async fn reset() -> Result<(), anyhow::Error> {
    let key = "/alerts/";
    Ok(db::delete(key, true, db::NO_NEED_WATCH, None).await?)
}

/// Loads the alerts of `orgs` into the caches; an alert row this version cannot read is skipped
/// by the table layer, so it cannot stop the node from starting.
async fn cache_orgs<C: ConnectionTrait>(
    conn: &C,
    orgs: HashSet<String>,
) -> Result<(), anyhow::Error> {
    let mut alerts: Vec<(Folder, Alert)> = Vec::new();
    for org_name in orgs {
        let alerts_in_orgs = table::list(conn, ListAlertsParams::new(&org_name)).await?;
        alerts.extend(alerts_in_orgs);
    }

    for alert in alerts {
        let alert_id = alert.1.id.map_or("".to_string(), |id| id.to_string());
        if alert.1.is_real_time {
            let mut cacher = STREAM_ALERTS.write().await;
            let stream_key =
                cache_stream_key(&alert.1.org_id, alert.1.stream_type, &alert.1.stream_name);
            let group = cacher.entry(stream_key.to_string()).or_default();
            group.push(alert_id.clone());
        }

        let mut cacher = ALERTS.write().await;
        let alert_cache_key = cache_alert_key(&alert.1.org_id, &alert_id);
        cacher.insert(alert_cache_key, (alert.0, Arc::new(alert.1)));
    }
    log::info!("Alerts Cached");
    Ok(())
}

async fn put_into_cache(
    org: String,
    alert_id: String,
    _folder_id: Option<String>,
) -> Result<(), anyhow::Error> {
    let client = get_orm_client_rw().await;
    let Ok(alert_id_ksuid) = svix_ksuid::Ksuid::from_str(&alert_id) else {
        log::error!(
            "Error parsing alert id into Ksuid while putting the alert into cache, org_id: {org}"
        );
        return Ok(());
    };
    let item_value = match table::get_by_id(client, &org, alert_id_ksuid).await {
        Ok(Some(val)) => val,
        Ok(None) => {
            log::error!("Tried to get alert that does not exist in DB, org_id: {org}");
            return Ok(());
        }
        Err(e) => {
            log::error!("Error getting value: org_id: {org}, error: {e}");
            return Ok(());
        }
    };
    // Put into the Stream Alerts cache if the alert is a realtime alert
    // For realtime alerts, while processing ingestion requests, we need
    // alerts by the stream-type and stream name, hence we are using two
    // different caches - 1. STREAM_ALERTS to store alert ids grouped by
    // stream name, and 2. ALERTS to store the whole alert body with key
    // of `org/alert_id`
    if item_value.1.is_real_time {
        let mut stream_alerts_id_cacher = STREAM_ALERTS.write().await;
        let stream_key =
            cache_stream_key(&org, item_value.1.stream_type, &item_value.1.stream_name);
        let group = stream_alerts_id_cacher
            .entry(stream_key.to_string())
            .or_default();
        if !group.contains(&alert_id) {
            group.push(alert_id.clone());
        }
    }
    // Store the alert in the ALERTS cache as well with the  alert body
    let mut alerts_cacher = ALERTS.write().await;
    let alert_cache_key = cache_alert_key(&org, &alert_id);
    alerts_cacher.insert(alert_cache_key, (item_value.0, Arc::new(item_value.1)));
    Ok(())
}

async fn delete_from_cache(org: String, alert_id: String) -> Result<(), anyhow::Error> {
    // First delete from the alerts cache and then from stream_alerts cache if required
    let mut alerts_cacher = ALERTS.write().await;
    let alert_cache_key = cache_alert_key(&org, &alert_id);
    let removed_item = alerts_cacher.remove(&alert_cache_key);
    if let Some(removed_alert) = removed_item {
        // Remove the alert from STREAM_ALERTS cache if it is required
        let mut cacher = STREAM_ALERTS.write().await;
        let stream_key = cache_stream_key(
            &org,
            removed_alert.1.stream_type,
            &removed_alert.1.stream_name,
        );
        let group = match cacher.get_mut(&stream_key) {
            Some(v) => v,
            None => return Ok(()),
        };
        group.retain(|v| v.ne(&alert_id));
    }

    Ok(())
}

fn default_folder_params(
    org_id: &str,
    stream_type: Option<StreamType>,
    stream_name: Option<&str>,
) -> ListAlertsParams {
    let params = ListAlertsParams::new(org_id).in_folder("default");
    if let Some(stream_name) = stream_name {
        params.for_stream(stream_type.unwrap_or_default(), Some(stream_name))
    } else {
        params
    }
}

pub async fn get_alert_from_cache(org_id: &str, alert_id: &str) -> Option<(Folder, Alert)> {
    let alerts_cacher = ALERTS.read().await;
    alerts_cacher
        .get(&cache_alert_key(org_id, alert_id))
        .map(|(folder, alert)| (folder.clone(), Alert::clone(alert)))
}

/// The cached alert itself, shared rather than copied, without its folder.
pub async fn get_shared_alert_from_cache(org_id: &str, alert_id: &str) -> Option<Arc<Alert>> {
    let alerts_cacher = ALERTS.read().await;
    alerts_cacher
        .get(&cache_alert_key(org_id, alert_id))
        .map(|(_, alert)| alert.clone())
}

/// The cached alert's folder id, read without copying the alert or its folder.
pub async fn get_cached_folder_id(org_id: &str, alert_id: &str) -> Option<String> {
    ALERTS
        .read()
        .await
        .get(&cache_alert_key(org_id, alert_id))
        .map(|(folder, _)| folder.folder_id.clone())
}

/// Resolve a tag filter to the set of alert IDs carrying **every** tag (PT-8).
///
/// Lives here because this module owns the `ALERTS` cache; the infra layer
/// that builds the SQL cannot reach it. Returns IDs, which the caller pushes
/// into the query as a chunked predicate so pagination and sorting stay
/// SQL-side and correct.
///
/// **Consistency is eventual (D24).** The cache is updated asynchronously from
/// coordinator watch events, so a filter issued immediately after a create or
/// retag can miss the new row until the next cycle. Accepted for a list
/// filter; do NOT reuse this for anything requiring read-after-write.
pub async fn resolve_alert_ids_by_tags(org_id: &str, filter_tags: &[String]) -> Vec<String> {
    if filter_tags.is_empty() {
        return vec![];
    }
    let prefix = format!("{org_id}/");
    let alerts_cacher = ALERTS.read().await;
    alerts_cacher
        .iter()
        .filter(|(key, _)| key.starts_with(&prefix))
        .filter(|(_, (_, alert))| {
            config::meta::alerts::tags::matches_all_tags(&alert.tags, filter_tags)
        })
        .filter_map(|(_, (_, alert))| alert.id.map(|id| id.to_string()))
        .collect()
}

/// Ids of the org's cached alerts that `keep` accepts, given each one's id.
pub async fn cached_alert_ids(org_id: &str, keep: impl Fn(&str, &Alert) -> bool) -> Vec<String> {
    cached_alerts(org_id, |id, alert| keep(id, alert).then(|| id.to_string())).await
}

/// What `pick` takes from each of the org's cached alerts, given its id, under one read lock.
pub async fn cached_alerts<T>(org_id: &str, pick: impl Fn(&str, &Alert) -> Option<T>) -> Vec<T> {
    let prefix = format!("{org_id}/");
    let alerts_cacher = ALERTS.read().await;
    alerts_cacher
        .iter()
        .filter(|(key, _)| key.starts_with(&prefix))
        .filter_map(|(_, (_, alert))| alert.id.map(|id| (id.to_string(), alert)))
        .filter_map(|(id, alert)| pick(&id, alert))
        .collect()
}

/// Ids of the org's SIEM detections (`context_attributes.siem == "true"`), from the alert cache.
#[cfg(feature = "enterprise")]
pub async fn resolve_siem_alert_ids(org_id: &str) -> Vec<String> {
    let prefix = format!("{org_id}/");
    let alerts_cacher = ALERTS.read().await;
    alerts_cacher
        .iter()
        .filter(|(key, _)| key.starts_with(&prefix))
        .filter(|(_, (_, alert))| is_siem_detection(alert.context_attributes.as_ref()))
        .filter_map(|(_, (_, alert))| alert.id.map(|id| id.to_string()))
        .collect()
}

/// The org's cached SIEM detections among `alert_ids`, and the ids the alert cache does not hold.
#[cfg(feature = "enterprise")]
pub async fn cached_siem_alerts_among<'a>(
    org_id: &str,
    alert_ids: &[&'a str],
) -> (std::collections::HashSet<String>, Vec<&'a str>) {
    let alerts_cacher = ALERTS.read().await;
    let mut siem = std::collections::HashSet::new();
    let mut uncached = Vec::new();
    for &id in alert_ids {
        match alerts_cacher.get(&cache_alert_key(org_id, id)) {
            Some((_, alert)) if is_siem_detection(alert.context_attributes.as_ref()) => {
                siem.insert(id.to_string());
            }
            Some(_) => {}
            None => uncached.push(id),
        }
    }
    (siem, uncached)
}

/// Whether any of `alert_ids` is a cached SIEM detection of the org, by keyed lookup.
pub async fn any_siem_alert<'a>(
    org_id: &str,
    alert_ids: impl IntoIterator<Item = &'a str>,
) -> bool {
    let alerts_cacher = ALERTS.read().await;
    alert_ids.into_iter().any(|id| {
        alerts_cacher
            .get(&cache_alert_key(org_id, id))
            .is_some_and(|(_, alert)| is_siem_detection(alert.context_attributes.as_ref()))
    })
}

/// Distinct tags in an org with occurrence counts, for the facet endpoint
/// (PT-8b).
///
/// Returns unsorted, unfiltered pairs. **The caller MUST apply permission
/// filtering** before exposing these: tag values leak service, environment,
/// team and customer names, so an org-wide scan is not a safe response on its
/// own (D23). `visible_alert_ids` is the caller's already-authorized set.
pub async fn tag_counts_for_alerts(
    org_id: &str,
    visible_alert_ids: &[String],
) -> Vec<(String, u64)> {
    let prefix = format!("{org_id}/");
    let visible: std::collections::HashSet<&str> =
        visible_alert_ids.iter().map(|s| s.as_str()).collect();
    let alerts_cacher = ALERTS.read().await;
    let mut counts: hashbrown::HashMap<String, u64> = hashbrown::HashMap::new();
    for (key, (_, alert)) in alerts_cacher.iter() {
        if !key.starts_with(&prefix) {
            continue;
        }
        let Some(id) = alert.id.map(|i| i.to_string()) else {
            continue;
        };
        if !visible.contains(id.as_str()) {
            continue;
        }
        for tag in &alert.tags {
            *counts.entry(tag.clone()).or_insert(0) += 1;
        }
    }
    counts.into_iter().collect()
}

/// Returns the key used to store stream (real-time) alerts in the in-memory cache, grouped by
/// stream.
pub fn cache_stream_key(org: &str, stream_type: StreamType, stream_name: &str) -> String {
    format!("{org}/{stream_type}/{stream_name}")
}

/// Returns key used to store all the alerts in the in-memory cache
pub fn cache_alert_key(org: &str, alert_id: &str) -> String {
    format!("{org}/{alert_id}")
}

/// Returns the key used to schedule a trigger for the alert.
pub fn scheduler_key(alert_id: Option<Ksuid>) -> String {
    alert_id.map_or_else(|| DEFAULT_FOLDER.to_string(), |id| id.to_string())
}

/// Tells the cluster and the scheduler about an alert already written to the table.
pub async fn announce_update(
    org_id: &str,
    folder_id: Option<&str>,
    alert: Alert,
) -> Result<Alert, infra::errors::Error> {
    let schedule_key = scheduler_key(alert.id);

    infra::coordinator::alerts::emit_put_event(org_id, &alert, folder_id.map(|id| id.to_string()))
        .await?;
    #[cfg(feature = "enterprise")]
    super_cluster::emit_update_event(org_id, folder_id, alert.clone()).await?;

    let next_run_at = if alert.trigger_condition.frequency_type == FrequencyType::Cron {
        match alert
            .trigger_condition
            .get_next_trigger_time(true, alert.tz_offset, false, None)
        {
            Ok(t) => t,
            Err(e) => {
                log::error!(
                    "Failed to compute next trigger time for alert {schedule_key}: org_id: {org_id}, error: {e}"
                );
                now_micros()
            }
        }
    } else {
        now_micros()
    };
    let mut trigger = db::scheduler::Trigger {
        org: org_id.to_string(),
        module_key: schedule_key.clone(),
        next_run_at,
        is_realtime: alert.is_real_time,
        is_silenced: false,
        ..Default::default()
    };

    if let Ok(job) =
        db::scheduler::get(org_id, db::scheduler::TriggerModule::Alert, &schedule_key).await
    {
        trigger.data = job.data;
        trigger.start_time = job.start_time;
        let _ = db::scheduler::update_trigger(trigger, false, "")
            .await
            .map_err(|e| {
                log::error!("Failed to update trigger for alert {schedule_key}: org_id: {org_id}, error: {e}");
            });
    } else {
        let _ = db::scheduler::push(trigger).await.map_err(|e| {
            log::error!(
                "Failed to save trigger for alert {schedule_key}: org_id: {org_id}, error: {e}"
            );
            e
        });
    }

    Ok(alert)
}

#[cfg(test)]
mod tests {
    use config::meta::stream::StreamType;
    use svix_ksuid::Ksuid;

    use super::*;

    #[test]
    fn test_cache_stream_key_logs() {
        let key = cache_stream_key("myorg", StreamType::Logs, "nginx");
        assert_eq!(key, "myorg/logs/nginx");
    }

    #[test]
    fn test_cache_stream_key_metrics() {
        let key = cache_stream_key("acme", StreamType::Metrics, "cpu_usage");
        assert_eq!(key, "acme/metrics/cpu_usage");
    }

    #[test]
    fn test_cache_stream_key_traces() {
        let key = cache_stream_key("default", StreamType::Traces, "http_spans");
        assert_eq!(key, "default/traces/http_spans");
    }

    #[test]
    fn test_cache_alert_key() {
        let key = cache_alert_key("myorg", "alert-123");
        assert_eq!(key, "myorg/alert-123");
    }

    #[test]
    fn test_scheduler_key_none_returns_default_folder() {
        let key = scheduler_key(None);
        assert_eq!(key, "default");
    }

    #[test]
    fn test_scheduler_key_some_ksuid() {
        use svix_ksuid::KsuidLike;
        let ksuid = Ksuid::new(None, None);
        let expected = ksuid.to_string();
        let key = scheduler_key(Some(ksuid));
        assert_eq!(key, expected);
    }

    fn alert_row(
        org: &str,
        id: &str,
        query_conditions: Option<serde_json::Value>,
    ) -> infra::table::entity::alerts::Model {
        infra::table::entity::alerts::Model {
            id: id.to_string(),
            org: org.to_string(),
            folder_id: "folder_pk".to_string(),
            name: format!("alert-{id}"),
            stream_type: "logs".to_string(),
            stream_name: "s".to_string(),
            is_real_time: false,
            destinations: serde_json::json!([]),
            template: None,
            context_attributes: None,
            row_template: None,
            row_template_type: 0,
            description: None,
            enabled: true,
            tz_offset: 0,
            last_triggered_at: None,
            last_satisfied_at: None,
            query_type: 0,
            query_conditions,
            query_sql: None,
            query_promql: None,
            query_promql_condition: None,
            query_aggregation: None,
            query_promql_multi_alert: None,
            query_promql_rule_mode: None,
            query_vrl_function: None,
            query_search_event_type: None,
            query_multi_time_range: None,
            trigger_threshold_operator: ">".to_string(),
            trigger_period_seconds: 900,
            trigger_threshold_count: 1,
            trigger_thresholds: None,
            priority: None,
            tags: None,
            slo_id: None,
            oncall_team: None,
            runbook_url: None,
            incident_title_template: None,
            query_slo_condition: None,
            trigger_frequency_type: 1,
            trigger_frequency_seconds: 300,
            trigger_frequency_cron: None,
            trigger_frequency_cron_timezone: None,
            trigger_silence_seconds: 0,
            trigger_tolerance_seconds: None,
            owner: None,
            last_edited_by: None,
            updated_at: None,
            align_time: false,
            dedup_enabled: false,
            dedup_time_window_minutes: None,
            dedup_config: None,
            creates_incident: false,
            workflows: serde_json::json!([]),
            pending_period_sec: 0,
            notify_on_recovery: None,
            recovery_destinations: None,
            warning_destinations: None,
            keep_firing_for_seconds: None,
            suppress_repeats: None,
            suppression: None,
        }
    }

    #[tokio::test]
    async fn test_cache_orgs_skips_an_alert_this_version_cannot_read() {
        use infra::table::entity::{alerts, folders};
        use sea_orm::{ActiveModelTrait, ActiveValue::Set, Database, Schema};
        use svix_ksuid::KsuidLike;

        const ORG: &str = "cache_skips_unreadable";
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        for create in [
            schema.create_table_from_entity(folders::Entity),
            schema.create_table_from_entity(alerts::Entity),
        ] {
            db.execute(backend.build(&create)).await.unwrap();
        }
        folders::ActiveModel {
            id: Set("folder_pk".to_string()),
            org: Set(ORG.to_string()),
            folder_id: Set(DEFAULT_FOLDER.to_string()),
            name: Set("default".to_string()),
            description: Set(None),
            icon: Set(None),
            r#type: Set(1),
        }
        .insert(&db)
        .await
        .unwrap();
        let future_rule = serde_json::json!({"version": 2, "conditions": {
            "filterType": "group", "logicalOperator": "AND", "conditions": [
                {"filterType": "condition", "column": "level", "operator": "future_op",
                 "value": ["error"], "logicalOperator": "AND"}]}});
        let ids = [Ksuid::new(None, None), Ksuid::new(None, None)].map(|id| id.to_string());
        for (id, conditions) in ids.iter().zip([None, Some(future_rule)]) {
            alerts::ActiveModel::from(alert_row(ORG, id, conditions))
                .insert(&db)
                .await
                .unwrap();
        }

        cache_orgs(&db, HashSet::from([ORG.to_string()]))
            .await
            .unwrap();

        let cached = ALERTS.read().await;
        assert!(cached.contains_key(&cache_alert_key(ORG, &ids[0])));
        assert!(!cached.contains_key(&cache_alert_key(ORG, &ids[1])));
    }
}

/// Helper functions for sending events to the super cluster queue.
#[cfg(feature = "enterprise")]
mod super_cluster {
    use config::{
        get_config,
        meta::{alerts::alert::Alert, stream::StreamType},
    };
    use infra::errors::Error;
    use o2_enterprise::enterprise::common::config::get_config as get_o2_config;
    use svix_ksuid::Ksuid;

    /// Sends event to the super cluster queue indicating that an alert has been
    /// created in the database.
    pub async fn emit_create_event(
        org: &str,
        folder_id: &str,
        alert: Alert,
    ) -> Result<(), infra::errors::Error> {
        let o2_config = get_o2_config();
        let oss_config = get_config();
        if o2_config.super_cluster.enabled && !oss_config.common.local_mode {
            // let key = alert_key(org, alert.stream_type, &alert.stream_name, &alert.name);
            // let value = json::to_vec(&alert)?.into();
            log::debug!("Sending super cluster alert creation event: {alert:?}");
            // o2_enterprise::enterprise::super_cluster::queue::put(&key, value, true, None)
            //     .await
            //     .map_err(|e| Error::Message(e.to_string()))?;
            o2_enterprise::enterprise::super_cluster::queue::alerts_create(org, folder_id, alert)
                .await
                .map_err(|e| Error::Message(e.to_string()))?;
        }
        Ok(())
    }

    /// Sends event to the super cluster queue indicating that an alert has been
    /// updated in the database.
    pub async fn emit_update_event(
        org: &str,
        folder_id: Option<&str>,
        alert: Alert,
    ) -> Result<(), infra::errors::Error> {
        let o2_config = get_o2_config();
        let oss_config = get_config();
        if o2_config.super_cluster.enabled && !oss_config.common.local_mode {
            // let key = alert_key(org, alert.stream_type, &alert.stream_name, &alert.name);
            // let value = json::to_vec(&alert)?.into();
            log::debug!("Sending super cluster alert update event: {alert:?}");
            // o2_enterprise::enterprise::super_cluster::queue::put(&key, value, true, None)
            //     .await
            //     .map_err(|e| Error::Message(e.to_string()))?;
            o2_enterprise::enterprise::super_cluster::queue::alerts_update(org, folder_id, alert)
                .await
                .map_err(|e| Error::Message(e.to_string()))?;
        }
        Ok(())
    }

    /// Sends event to the super cluster queue indicating that an alert has been
    /// deleted from the database.
    pub async fn emit_delete_event(
        org: &str,
        stream_type: StreamType,
        stream_name: &str,
        alert_name: &str,
        alert_id: Ksuid,
    ) -> Result<(), infra::errors::Error> {
        let o2_config = get_o2_config();
        let oss_config = get_config();
        if o2_config.super_cluster.enabled && !oss_config.common.local_mode {
            let key = alert_key(org, stream_type, stream_name, alert_name);
            log::debug!("Sending super cluster alert delete event: {key:?}");
            // o2_enterprise::enterprise::super_cluster::queue::delete(&key, false, true, None)
            //     .await
            //     .map_err(|e| Error::Message(e.to_string()))?;
            o2_enterprise::enterprise::super_cluster::queue::alerts_delete(org, alert_id)
                .await
                .map_err(|e| Error::Message(e.to_string()))?;
        }
        Ok(())
    }

    /// Sends event to the super cluster queue indicating that all alert have
    /// been deleted from the database.
    pub async fn _emit_delete_all_event() -> Result<(), infra::errors::Error> {
        let o2_config = get_o2_config();
        let oss_config = get_config();
        if o2_config.super_cluster.enabled && !oss_config.common.local_mode {
            o2_enterprise::enterprise::super_cluster::queue::delete("/alerts/", true, false, None)
                .await
                .map_err(|e| Error::Message(e.to_string()))?;
        }
        Ok(())
    }

    /// Returns the key used to identify an individual alert in events sent to
    /// the super cluster queue.
    fn alert_key(
        org: &str,
        stream_type: StreamType,
        stream_name: &str,
        alert_name: &str,
    ) -> String {
        format!("/alerts/{org}/{stream_type}/{stream_name}/{alert_name}")
    }
}
