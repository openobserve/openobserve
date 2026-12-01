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

use std::str::FromStr;

use config::meta::triggers::{Trigger, TriggerModule, TriggerRunStamp};
#[allow(clippy::single_component_path_imports)]
use db;
use infra::{
    db::get_orm_client_ro,
    errors::{Error, Result},
    scheduler,
};
use o2_enterprise::enterprise::{
    scheduled_jobs::StatusUpdateTuple,
    super_cluster::queue::{Message, MessageType},
};
pub(crate) async fn process(msg: Message) -> Result<()> {
    match msg.message_type {
        MessageType::SchedulerPush => {
            push(msg).await?;
        }
        MessageType::SchedulerUpdate => {
            update(msg).await?;
        }
        MessageType::SchedulerUpdateStatus => {
            update_status(msg).await?;
        }
        MessageType::SchedulerDelete => {
            delete(msg).await?;
        }
        MessageType::BulkSchedulerUpdate => {
            bulk_update(msg).await?;
        }
        MessageType::BulkSchedulerStatusUpdate => {
            bulk_update_status(msg).await?;
        }
        MessageType::SchedulerRunStamp => {
            run_stamp(msg).await?;
        }
        _ => {
            log::error!(
                "[SUPER_CLUSTER:DB] Invalid message: type: {:?}, key: {}",
                msg.message_type,
                msg.key
            );
            return Err(Error::Message("Invalid message type".to_string()));
        }
    }
    Ok(())
}

async fn push(msg: Message) -> Result<()> {
    let Some(mut trigger) = replicated_trigger(&msg)? else {
        return Ok(());
    };
    if trigger.module == TriggerModule::Alert {
        trigger_modify_module_key(&mut trigger).await?;
    }
    if let Err(e) = scheduler::push(trigger.clone()).await {
        log::error!(
            "[SUPER_CLUSTER:sync] Failed to push scheduler: {}/{:?}/{}, error: {}",
            trigger.org,
            trigger.module,
            trigger.module_key,
            e
        );
        return Err(e);
    }
    Ok(())
}

async fn update(msg: Message) -> Result<()> {
    let Some(mut trigger) = replicated_trigger(&msg)? else {
        return Ok(());
    };
    if trigger.module == TriggerModule::Alert {
        trigger_modify_module_key(&mut trigger).await?;
    }
    // check if the scheduled job exists
    if scheduler::get(&trigger.org, trigger.module.clone(), &trigger.module_key)
        .await
        .is_ok()
    {
        // Update trigger in super cluster with clone = true, so that it copies everything
        scheduler::update_trigger(trigger.clone(), true)
            .await
            .map_err(|e| {
                let error_msg = format!(
                    "[SUPER_CLUSTER:sync] Failed to update scheduler: {}/{:?}/{}, error: {}",
                    trigger.org, trigger.module, trigger.module_key, e
                );
                log::error!("{error_msg}");
                anyhow::anyhow!(error_msg)
            })?;
        return Ok(());
    }
    // First check if the module record exists in this region, to verify that the module record
    // is not deleted.
    let conn = get_orm_client_ro().await;
    match trigger.module {
        TriggerModule::Alert => {
            let Ok(alert_id) = svix_ksuid::Ksuid::from_str(&trigger.module_key) else {
                log::error!(
                    "[SUPER_CLUSTER:sync] Invalid module_key format for alert: {}. No need to sync this trigger",
                    trigger.module_key
                );
                return Ok(());
            };
            if let Ok(Some(_)) = db::alerts::alert::get_by_id(conn, &trigger.org, alert_id).await {
                // We need to add this trigger to the db in this region
                scheduler::push(trigger.clone()).await.map_err(|e| {
                    let error_msg = format!(
                        "[SUPER_CLUSTER:sync] Failed to push scheduler: {}/{:?}/{}, error: {}",
                        trigger.org, trigger.module, trigger.module_key, e
                    );
                    log::error!("{error_msg}");
                    anyhow::anyhow!(error_msg)
                })?;
            } else {
                log::warn!(
                    "[SUPER_CLUSTER:sync] Alert not found for module_key: {}. No need to sync this trigger",
                    trigger.module_key
                );
            }
        }
        TriggerModule::Report => {
            if db::dashboards::reports::get_by_id(conn, &trigger.module_key)
                .await
                .is_ok()
            {
                // We need to add this trigger to the db in this region
                scheduler::push(trigger.clone()).await.map_err(|e| {
                    let error_msg = format!(
                        "[SUPER_CLUSTER:sync] Failed to push scheduler: {}/{:?}/{}, error: {}",
                        trigger.org, trigger.module, trigger.module_key, e
                    );
                    log::error!("{error_msg}");
                    anyhow::anyhow!(error_msg)
                })?;
            } else {
                log::warn!(
                    "[SUPER_CLUSTER:sync] Report not found for module_key: {}. No need to sync this trigger",
                    trigger.module_key
                );
            }
        }
        TriggerModule::DerivedStream => {
            let Ok((_, _, _, pipeline_id)) =
                openobserve_core::alerts::scheduler::handlers::get_pipeline_info_from_module_key(
                    &trigger.module_key,
                )
            else {
                log::error!(
                    "[SUPER_CLUSTER:sync] Invalid module_key format for derived stream: {}. No need to sync this trigger",
                    trigger.module_key
                );
                return Ok(());
            };
            if infra::pipeline::get_by_id(&pipeline_id).await.is_ok() {
                // We need to add this trigger to the db in this region
                scheduler::push(trigger.clone()).await.map_err(|e| {
                    let error_msg = format!(
                        "[SUPER_CLUSTER:sync] Failed to push scheduler: {}/{:?}/{}, error: {}",
                        trigger.org, trigger.module, trigger.module_key, e
                    );
                    log::error!("{error_msg}");
                    anyhow::anyhow!(error_msg)
                })?;
            } else {
                log::warn!(
                    "[SUPER_CLUSTER:sync] Derived stream not found for module_key: {}. No need to sync this trigger",
                    trigger.module_key
                );
            }
        }
        TriggerModule::Backfill => {
            // For backfill jobs, check if the backfill job exists in the backfill_jobs table
            let job_id = &trigger.module_key;
            if infra::table::backfill_jobs::get(&trigger.org, job_id)
                .await
                .is_ok()
            {
                // We need to add this trigger to the db in this region
                scheduler::push(trigger.clone()).await.map_err(|e| {
                    let error_msg = format!(
                        "[SUPER_CLUSTER:sync] Failed to push scheduler: {}/{:?}/{}, error: {}",
                        trigger.org, trigger.module, trigger.module_key, e
                    );
                    log::error!("{error_msg}");
                    anyhow::anyhow!(error_msg)
                })?;
            } else {
                log::warn!(
                    "[SUPER_CLUSTER:sync] Backfill job not found for module_key: {}. No need to sync this trigger",
                    trigger.module_key
                );
            }
        }
        TriggerModule::QueryRecommendations => {
            todo!("We will get here eventually")
        }
        // D21: rollouts are region-local, like the collectors and connections they act on.
        TriggerModule::FleetRollout => {
            log::debug!(
                "[SUPER_CLUSTER:sync] fleet rollout jobs are region-local: {}",
                trigger.module_key
            );
        }
        TriggerModule::OncallSlackSync => {
            log::debug!(
                "[SUPER_CLUSTER:sync] on-call Slack sync jobs are region-local: {}",
                trigger.module_key
            );
        }
        // Each region's engine reads only that region's data, so each region keeps its own row.
        TriggerModule::AutoObserve => {
            log::debug!(
                "[SUPER_CLUSTER:sync] autoobserve engine jobs are region-local: {}",
                trigger.module_key
            );
        }
        TriggerModule::IncidentRecovery | TriggerModule::IncidentHousekeeping => {}
        // Keyed on the response record. Pushing a timer for a record this
        // region has not synced yet would create a job that escalates
        // nothing; the handler drops such a job, but not creating it is
        // cheaper and keeps the timeline free of phantom ticks.
        TriggerModule::OncallEscalation => {
            if infra::table::oncall_responses::get(&trigger.org, &trigger.module_key)
                .await
                .unwrap_or(None)
                .is_some()
            {
                scheduler::push(trigger.clone()).await.map_err(|e| {
                    let error_msg = format!(
                        "[SUPER_CLUSTER:sync] Failed to push scheduler: {}/{:?}/{}, error: {}",
                        trigger.org, trigger.module, trigger.module_key, e
                    );
                    log::error!("{error_msg}");
                    Error::Message(error_msg)
                })?;
            } else {
                log::warn!(
                    "[SUPER_CLUSTER:sync] On-call response not found for module_key: {}. No need to sync this trigger",
                    trigger.module_key
                );
            }
        }
        // Keyed on the org's config; a trigger whose config has not synced would only back off.
        TriggerModule::AlertCalibration => {
            if infra::table::alert_calibration::get_by_id(conn, &trigger.org, &trigger.module_key)
                .await
                .unwrap_or(None)
                .is_some()
            {
                scheduler::push(trigger.clone()).await.map_err(|e| {
                    let error_msg = format!(
                        "[SUPER_CLUSTER:sync] Failed to push scheduler: {}/{:?}/{}, error: {}",
                        trigger.org, trigger.module, trigger.module_key, e
                    );
                    log::error!("{error_msg}");
                    Error::Message(error_msg)
                })?;
            } else {
                log::warn!(
                    "[SUPER_CLUSTER:sync] Alert calibration config not found for module_key: {}. No need to sync this trigger",
                    trigger.module_key
                );
            }
        }
        // Both SLO modules key on the SLO, so they share one existence check.
        // Pushing a trigger whose SLO has not synced yet would create a job
        // that fires against nothing; the handler reschedules in that case,
        // but not creating it is cheaper.
        TriggerModule::Slo | TriggerModule::SloBackfill => {
            if infra::table::slos::get(conn, &trigger.org, &trigger.module_key)
                .await
                .unwrap_or(None)
                .is_some()
            {
                scheduler::push(trigger.clone()).await.map_err(|e| {
                    let error_msg = format!(
                        "[SUPER_CLUSTER:sync] Failed to push scheduler: {}/{:?}/{}, error: {}",
                        trigger.org, trigger.module, trigger.module_key, e
                    );
                    log::error!("{error_msg}");
                    Error::Message(error_msg)
                })?;
            } else {
                log::warn!(
                    "[SUPER_CLUSTER:sync] SLO not found for module_key: {}. No need to sync this trigger",
                    trigger.module_key
                );
            }
        }
        TriggerModule::AnomalyDetection => {
            // Only sync if the anomaly detection config still exists in this region.
            if infra::table::anomaly_detection::config::get_by_id(
                conn,
                &trigger.org,
                &trigger.module_key,
            )
            .await
            .unwrap_or(None)
            .is_some()
            {
                scheduler::push(trigger.clone()).await.map_err(|e| {
                    let error_msg = format!(
                        "[SUPER_CLUSTER:sync] Failed to push scheduler: {}/{:?}/{}, error: {}",
                        trigger.org, trigger.module, trigger.module_key, e
                    );
                    log::error!("{error_msg}");
                    anyhow::anyhow!(error_msg)
                })?;
            } else {
                log::warn!(
                    "[SUPER_CLUSTER:sync] Anomaly detection config not found for module_key: {}. No need to sync this trigger",
                    trigger.module_key
                );
            }
        }
        TriggerModule::CompositeAlert => {
            // Only sync if the composite alert still exists in this region.
            if infra::table::alert_composites::get_by_id(conn, &trigger.org, &trigger.module_key)
                .await
                .unwrap_or(None)
                .is_some()
            {
                scheduler::push(trigger.clone()).await.map_err(|e| {
                    let error_msg = format!(
                        "[SUPER_CLUSTER:sync] Failed to push scheduler: {}/{:?}/{}, error: {}",
                        trigger.org, trigger.module, trigger.module_key, e
                    );
                    log::error!("{error_msg}");
                    anyhow::anyhow!(error_msg)
                })?;
            } else {
                log::warn!(
                    "[SUPER_CLUSTER:sync] Composite alert not found for module_key: {}. No need to sync this trigger",
                    trigger.module_key
                );
            }
        }
    }
    Ok(())
}

async fn update_status(msg: Message) -> Result<()> {
    let Some(mut trigger) = replicated_trigger(&msg)? else {
        return Ok(());
    };
    if trigger.module == TriggerModule::Alert {
        trigger_modify_module_key(&mut trigger).await?;
    }
    if let Err(e) = scheduler::update_status(
        &trigger.org,
        trigger.module.clone(),
        &trigger.module_key,
        trigger.status,
        trigger.retries,
        // Only update trigger data if it is not empty
        if trigger.data.is_empty() {
            None
        } else {
            Some(&trigger.data)
        },
    )
    .await
    {
        log::error!(
            "[SUPER_CLUSTER:sync] Failed to update status for scheduler: {}/{:?}/{}, error: {}",
            trigger.org,
            trigger.module,
            trigger.module_key,
            e
        );
        return Err(e);
    }
    Ok(())
}

async fn bulk_update(msg: Message) -> Result<()> {
    let mut triggers: Vec<Trigger> = crate::payload(&msg)?;
    triggers.retain(|row| should_replicate(&row.org, &row.module, &row.module_key));
    if triggers.is_empty() {
        return Ok(());
    }
    if let Err(e) = scheduler::bulk_update_triggers(triggers).await {
        log::error!("[SUPER_CLUSTER:sync] Failed to bulk update triggers error: {e}");
        return Err(e);
    }
    Ok(())
}

async fn bulk_update_status(msg: Message) -> Result<()> {
    let mut updates: Vec<StatusUpdateTuple> = crate::payload(&msg)?;
    updates.retain(|(org, module, key, ..)| should_replicate(org, module, key));
    if updates.is_empty() {
        return Ok(());
    }
    if let Err(e) = scheduler::bulk_update_status(updates).await {
        log::error!("[SUPER_CLUSTER:sync] Failed to bulk update triggers error: {e}");
        return Err(e);
    }
    Ok(())
}

/// A stamp for a job this region lacks writes nothing; the next full row brings it.
async fn run_stamp(msg: Message) -> Result<()> {
    let mut stamp: TriggerRunStamp = crate::payload(&msg)?;
    stamp.module_key = alert_id_key(&stamp.org, &stamp.module_key).await?;
    if !scheduler::apply_run_stamp(&stamp).await? {
        log::debug!(
            "[SUPER_CLUSTER:sync] alert job {}/{}: run stamp skipped, no row or a newer claim",
            stamp.org,
            stamp.module_key
        );
    }
    Ok(())
}

async fn delete(msg: Message) -> Result<()> {
    let Some(mut trigger) = replicated_trigger(&msg)? else {
        return Ok(());
    };
    if trigger.module == TriggerModule::Alert {
        trigger_modify_module_key(&mut trigger).await?;
    }
    if let Err(e) =
        scheduler::delete(&trigger.org, trigger.module.clone(), &trigger.module_key).await
    {
        log::error!(
            "[SUPER_CLUSTER:sync] Failed to delete scheduler: {}/{:?}/{}, error: {}",
            trigger.org,
            trigger.module,
            trigger.module_key,
            e
        );
        return Err(e);
    }
    Ok(())
}

fn replicated_trigger(msg: &Message) -> Result<Option<Trigger>> {
    let trigger: Trigger = crate::payload(msg)?;
    Ok(should_replicate(&trigger.org, &trigger.module, &trigger.module_key).then_some(trigger))
}

fn should_replicate(org: &str, module: &TriggerModule, key: &str) -> bool {
    if matches!(
        module,
        TriggerModule::IncidentRecovery | TriggerModule::IncidentHousekeeping
    ) {
        log::debug!("[SUPER_CLUSTER:sync] Skipping single-region {module} trigger {org}/{key}");
        return false;
    }
    true
}

async fn trigger_modify_module_key(trigger: &mut Trigger) -> Result<()> {
    if trigger.module != TriggerModule::Alert {
        return Ok(());
    }
    trigger.module_key = alert_id_key(&trigger.org, &trigger.module_key).await?;
    Ok(())
}

/// The alert-id key for a legacy `stream_type/stream/name` key; any other key comes back as is.
async fn alert_id_key(org: &str, module_key: &str) -> Result<String> {
    // Return if the module_key is in new format (alert_id only)
    if !module_key.contains("/") {
        return Ok(module_key.to_string());
    }
    let parts = module_key.split("/").collect::<Vec<&str>>();

    if parts.len() != 3 {
        return Err(Error::Message(format!(
            "Invalid module_key format: {module_key}"
        )));
    }
    let stream_type = parts[0];
    let stream_name = parts[1];
    let alert_name = parts[2];

    // get alert id from alert name
    if let Some(alert) =
        db::alerts::alert::get_by_name(org, stream_type.into(), stream_name, alert_name).await?
    {
        return Ok(alert.get_unique_key());
    }
    Ok(module_key.to_string())
}

#[cfg(test)]
mod tests {
    use config::utils::json;

    use super::*;

    #[test]
    fn s38_incident_housekeeping_is_never_replicated() {
        assert!(!should_replicate(
            "acme",
            &TriggerModule::IncidentHousekeeping,
            "recovery_resync:acme",
        ));
    }

    #[tokio::test]
    async fn incident_recovery_messages_are_skipped() {
        assert_incident_messages_skipped(TriggerModule::IncidentRecovery, "check:held").await;
    }

    #[tokio::test]
    async fn s41_housekeeping_messages_are_skipped() {
        assert_incident_messages_skipped(TriggerModule::IncidentHousekeeping, "similarity:id")
            .await;
    }

    async fn assert_incident_messages_skipped(module: TriggerModule, module_key: &str) {
        let trigger = Trigger {
            org: "acme".to_owned(),
            module,
            module_key: module_key.to_owned(),
            ..Default::default()
        };
        let single = json::to_vec(&trigger).unwrap();
        let bulk = json::to_vec(&[&trigger]).unwrap();
        let status = json::to_vec(&[(
            &trigger.org,
            &trigger.module,
            &trigger.module_key,
            &trigger.status,
            trigger.retries,
            None::<String>,
        )])
        .unwrap();
        for (kind, payload) in [
            (MessageType::SchedulerPush, &single),
            (MessageType::SchedulerUpdate, &single),
            (MessageType::SchedulerUpdateStatus, &single),
            (MessageType::SchedulerDelete, &single),
            (MessageType::BulkSchedulerUpdate, &bulk),
            (MessageType::BulkSchedulerStatusUpdate, &status),
        ] {
            let msg = Message::new(
                "/scheduler/".to_owned(),
                Some(payload.clone().into()),
                None,
                false,
                kind,
            );
            process(msg).await.unwrap();
        }
    }

    fn stamp_message(value: Option<Vec<u8>>) -> Message {
        Message::new(
            "/scheduler/".to_string(),
            value.map(Into::into),
            None,
            false,
            MessageType::SchedulerRunStamp,
        )
    }

    #[tokio::test]
    async fn a_run_stamp_with_a_malformed_or_missing_payload_is_an_error_not_a_panic() {
        for value in [Some(b"not json".to_vec()), None] {
            assert!(process(stamp_message(value)).await.is_err());
        }
    }

    /// A two-part key is neither an alert id nor a legacy name, and is refused before any write.
    #[tokio::test]
    async fn a_run_stamp_key_goes_through_the_legacy_key_mapping() {
        let wire = br#"{"org":"o","module_key":"logs/default","status":"Waiting","retries":0,
            "start_time":2000,"end_time":2500,"next_run_at":3000,"period_end_time":1900,
            "tolerance":7,"last_satisfied_at":2000}"#;

        let err = process(stamp_message(Some(wire.to_vec())))
            .await
            .unwrap_err();

        assert!(
            err.to_string().contains("Invalid module_key format"),
            "{err}"
        );
    }
}
