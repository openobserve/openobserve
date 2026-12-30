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

//! The listener's self-alerts (LISTEN §8.2): ENT defines them, this keeps them in `_meta`.

use std::sync::atomic::{AtomicBool, Ordering};

use config::{
    META_ORG_ID,
    meta::{
        audit::{ChangeAction, ObjectType},
        folder::FolderType,
    },
};
use db::{alerts::destinations::DestinationError, folders::FolderError};
use infra::{db::get_orm_client_rw, table::kv_store};
use o2_enterprise::enterprise::autoobserve::{
    ports::AlertDef,
    self_alerts::{self, HEALTH_FOLDER, HEALTH_REVISION, HEALTH_TAG},
};
use svix_ksuid::Ksuid;

use super::managed;
use crate::alerts::alert::{self, AlertError};

/// What the stored alerts were last put at: `{revision}\n{definitions digest}\n{destination}`.
const APPLIED_KEY: &str = "_o2_ao/health_alerts";
const FOLDER_DESCRIPTION: &str = "Alerts on AutoObserve's own health";
const CHANGE_REASON: &str = "AutoObserve self-health alert";

static NO_DESTINATION_LOGGED: AtomicBool = AtomicBool::new(false);

/// What one pass left.
#[derive(Debug, PartialEq, Eq)]
pub enum Ensured {
    /// The listener does not run here, so none is kept and any a listener left is removed.
    Off,
    Done,
    /// These alerts wait for their stream's first data, or for a person's same-named alert to go;
    /// a later pass creates them.
    Waiting(Vec<String>),
}

/// Creates or updates the self-alerts; a pass after a finished one only reads one kv row.
pub async fn ensure() -> anyhow::Result<Ensured> {
    let (defs, every) = (self_alerts::definitions(), every_definition());
    if defs.is_empty() {
        remove_in(META_ORG_ID, &every).await?;
        return Ok(Ensured::Off);
    }
    ensure_in(
        META_ORG_ID,
        &defs,
        &every,
        HEALTH_REVISION,
        self_alerts::destination(),
    )
    .await
}

/// False once the listener does not run here and left nothing to roll back, so the job can stop.
pub async fn wanted() -> anyhow::Result<bool> {
    if !self_alerts::definitions().is_empty() {
        return Ok(true);
    }
    left_in(META_ORG_ID, &every_definition()).await
}

async fn ensure_in(
    org: &str,
    defs: &[AlertDef],
    known: &[AlertDef],
    revision: u32,
    destination: Option<String>,
) -> anyhow::Result<Ensured> {
    let destination = existing(org, destination).await?;
    let digest = config::utils::hash::sum64(&format!("{defs:?}"));
    let applied = format!(
        "{revision}\n{digest:x}\n{}",
        destination.as_deref().unwrap_or_default()
    );
    let stored = kv_store::get_primary(org, APPLIED_KEY)
        .await?
        .map(|row| row.value);
    if stored.as_deref() == Some(applied.as_bytes()) {
        return Ok(Ensured::Done);
    }
    // A mode that keeps fewer alerts changes the digest, so the ones it dropped go here.
    let stale: Vec<AlertDef> = known
        .iter()
        .filter(|k| !defs.iter().any(|d| d.name == k.name))
        .cloned()
        .collect();
    if !stale.is_empty() {
        remove_in(org, &stale).await?;
    }
    let folder = managed::folder(org, HEALTH_FOLDER, FOLDER_DESCRIPTION).await?;
    let mut waiting = Vec::new();
    for def in defs {
        match put(org, &folder, def, destination.as_deref()).await {
            Ok(true) => {}
            Ok(false) => waiting.push(def.name.clone()),
            Err(e) if matches!(e.downcast_ref(), Some(AlertError::StreamNotFound { .. })) => {
                waiting.push(def.name.clone())
            }
            Err(e) => return Err(e),
        }
    }
    if !waiting.is_empty() {
        return Ok(Ensured::Waiting(waiting));
    }
    kv_store::set(org, APPLIED_KEY, applied.as_bytes()).await?;
    Ok(Ensured::Done)
}

/// Clears the applied mark before the alerts, so a later listener always puts them back,
/// even when every alert was deleted by hand first.
async fn remove_in(org: &str, defs: &[AlertDef]) -> anyhow::Result<()> {
    kv_store::delete(org, APPLIED_KEY).await?;
    let ids = stored_ids(org, defs).await?;
    let conn = get_orm_client_rw().await;
    for id in ids {
        alert::delete_by_id(conn, org, id).await?;
        audit::record_change(audit::Change {
            reason: Some(CHANGE_REASON.to_string()),
            ..audit::Change::new(
                org,
                ObjectType::Alert,
                &id.to_string(),
                ChangeAction::Delete,
            )
        });
    }
    Ok(())
}

/// A stale applied mark is rollback work too: it would stop a later listener putting alerts back.
async fn left_in(org: &str, defs: &[AlertDef]) -> anyhow::Result<bool> {
    if kv_store::get_primary(org, APPLIED_KEY).await?.is_some() {
        return Ok(true);
    }
    Ok(!stored_ids(org, defs).await?.is_empty())
}

/// The ids of the `defs` alerts stored in the self-health folder that carry the health tag.
async fn stored_ids(org: &str, defs: &[AlertDef]) -> anyhow::Result<Vec<Ksuid>> {
    let folder = match db::folders::get_folder_by_name(org, HEALTH_FOLDER, FolderType::Alerts).await
    {
        Ok(folder) => folder.folder_id,
        Err(FolderError::NotFound) => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let conn = get_orm_client_rw().await;
    let mut ids = Vec::new();
    for def in defs {
        let stream_type = managed::stream_type(def)?;
        let stored = infra::table::alerts::get_by_name(
            conn,
            org,
            &folder,
            stream_type,
            &def.stream_name,
            &def.name,
        );
        ids.extend(
            stored
                .await?
                .filter(|(_, alert)| managed_by_us(alert))
                .and_then(|(_, alert)| alert.id),
        );
    }
    Ok(ids)
}

/// Every self-alert whatever the mode, so a node where the listener stopped knows what to remove.
fn every_definition() -> Vec<AlertDef> {
    let config = o2_enterprise::enterprise::common::config::get_config();
    self_alerts::alerts(config.common.audit_publish_interval)
}

/// The named destination when it exists; otherwise None, logged once a process.
async fn existing(org: &str, name: Option<String>) -> anyhow::Result<Option<String>> {
    if let Some(name) = &name {
        match db::alerts::destinations::get(org, name).await {
            Ok(_) => return Ok(Some(name.clone())),
            Err(DestinationError::NotFound) => {}
            Err(e) => return Err(e.into()),
        }
    }
    if !NO_DESTINATION_LOGGED.swap(true, Ordering::Relaxed) {
        match name {
            Some(name) => log::warn!(
                "[autoobserve] destination {name} does not exist in {org}; the self-health alerts have none"
            ),
            None => log::info!(
                "[autoobserve] O2_AUTOOBSERVE_HEALTH_DESTINATION is not set; the self-health alerts have no destination"
            ),
        }
    }
    Ok(None)
}

/// Creates the alert, or updates it in place keeping its id and whether a person turned it off;
/// false when a same-named alert without the health tag, a person's, holds its place.
async fn put(
    org: &str,
    folder: &str,
    def: &AlertDef,
    destination: Option<&str>,
) -> anyhow::Result<bool> {
    let mut alert = managed::alert_of(def)?;
    alert.tags = vec![HEALTH_TAG.to_string()];
    alert.destinations = destination.map(str::to_string).into_iter().collect();
    let conn = get_orm_client_rw().await;
    let (stream_type, stream) = (alert.stream_type, def.stream_name.as_str());
    let stored =
        infra::table::alerts::get_by_name(conn, org, folder, stream_type, stream, &def.name);
    let stored = stored.await?;
    // A row without its scheduler job never runs; saving it again recreates the job.
    let unchanged = match &stored {
        Some((_, s)) if managed_by_us(s) && holds(s, &alert) => {
            let id = s.id.map(|id| id.to_string()).unwrap_or_default();
            db::scheduler::exists(org, db::scheduler::TriggerModule::Alert, &id).await
        }
        _ => false,
    };
    let (saved, action) = match stored {
        Some((_, stored)) if !managed_by_us(&stored) => {
            log::warn!(
                "[autoobserve] alert {} in {org}/{HEALTH_FOLDER} lacks the {HEALTH_TAG} tag; left as it is",
                def.name
            );
            return Ok(false);
        }
        // Re-saving reschedules the alert and lifts its silence, so an unchanged one is left alone.
        Some(_) if unchanged => return Ok(true),
        Some((_, stored)) => {
            alert.id = stored.id;
            alert.enabled = stored.enabled;
            alert::update(conn, org, None, alert).await?
        }
        None => (
            alert::create(conn, org, folder, alert, false).await?,
            Some(ChangeAction::Create),
        ),
    };
    let Some(action) = action else {
        return Ok(true);
    };
    let id = saved.id.map(|id| id.to_string()).unwrap_or_default();
    audit::record_change(audit::Change {
        reason: Some(CHANGE_REASON.to_string()),
        ..audit::Change::new(org, ObjectType::Alert, &id, action)
    });
    Ok(true)
}

fn managed_by_us(alert: &config::meta::alerts::alert::Alert) -> bool {
    alert.tags.iter().any(|tag| tag == HEALTH_TAG)
}

/// Whether `stored` already has every field `put` writes as `wanted` has it.
fn holds(
    stored: &config::meta::alerts::alert::Alert,
    wanted: &config::meta::alerts::alert::Alert,
) -> bool {
    let written = |a: &config::meta::alerts::alert::Alert| {
        let t = &a.trigger_condition;
        serde_json::json!([
            a.description,
            a.query_condition.query_type,
            a.query_condition.sql,
            t.period,
            t.operator,
            t.threshold,
            t.frequency,
            t.frequency_type,
            t.silence,
            a.tags,
            a.destinations,
            a.last_edited_by,
        ])
    };
    written(stored) == written(wanted)
}

#[cfg(test)]
mod tests {
    use arrow_schema::{DataType, Field, Schema};
    use config::{
        meta::{folder::FolderType, stream::StreamType},
        utils::time::now_micros,
    };
    use o2_enterprise::enterprise::autoobserve::ports::Fires;
    use svix_ksuid::Ksuid;

    use super::*;

    fn def(name: &str, stream: &str, description: &str) -> AlertDef {
        AlertDef {
            name: name.to_string(),
            description: description.to_string(),
            stream_type: "logs".to_string(),
            stream_name: stream.to_string(),
            sql: format!("SELECT count(*) AS n FROM \"{stream}\""),
            period_s: 120,
            frequency_s: 120,
            fires: Fires::RowsAtLeast(1),
            silence_s: 0,
        }
    }

    async fn with_schema(org: &str, stream: &str) {
        let fields = vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("message", DataType::Utf8, true),
        ];
        infra::schema::merge(org, stream, StreamType::Logs, &Schema::new(fields), Some(1))
            .await
            .unwrap();
    }

    /// The alert in the self-health folder, which must exist.
    async fn stored(org: &str, stream: &str, name: &str) -> config::meta::alerts::alert::Alert {
        let folder = db::folders::get_folder_by_name(org, HEALTH_FOLDER, FolderType::Alerts);
        let folder = folder.await.unwrap().folder_id;
        let conn = get_orm_client_rw().await;
        infra::table::alerts::get_by_name(conn, org, &folder, StreamType::Logs, stream, name)
            .await
            .unwrap()
            .unwrap_or_else(|| panic!("{name} is stored"))
            .1
    }

    async fn written(org: &str, id: Option<Ksuid>) -> Option<i64> {
        let id = id.unwrap().to_string();
        infra::table::alerts::last_written_us(get_orm_client_rw().await, org, &id)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn self_alerts_are_put_once_per_revision_wait_for_their_stream_and_roll_back() {
        crate::ingestion::feature_writer::tests::meta_store().await;
        let org = format!("ao_health_{}", now_micros());
        with_schema(&org, "s_a").await;
        let defs = [def("ao_a", "s_a", "A"), def("ao_b", "s_b", "B")];

        let first = ensure_in(&org, &defs, &[], 1, Some("nope".to_string())).await;
        assert_eq!(first.unwrap(), Ensured::Waiting(vec!["ao_b".to_string()]));
        let a = stored(&org, "s_a", "ao_a").await;
        assert!(
            a.destinations.is_empty(),
            "a missing destination is left out"
        );
        let key = a.id.unwrap().to_string();
        let trigger = db::scheduler::get(&org, db::scheduler::TriggerModule::Alert, &key);
        let mut trigger = trigger.await.unwrap();
        trigger.is_silenced = true;
        let next_run = trigger.next_run_at;
        db::scheduler::update_trigger(trigger, false, "")
            .await
            .unwrap();
        let before = written(&org, a.id).await;
        let again = ensure_in(&org, &defs, &[], 1, None).await.unwrap();
        assert_eq!(again, Ensured::Waiting(vec!["ao_b".to_string()]));
        let after = db::scheduler::get(&org, db::scheduler::TriggerModule::Alert, &key);
        let after = after.await.unwrap();
        assert_eq!(
            (
                written(&org, a.id).await,
                after.next_run_at,
                after.is_silenced
            ),
            (before, next_run, true),
            "a waiting pass leaves a created alert alone"
        );
        db::scheduler::delete(&org, db::scheduler::TriggerModule::Alert, &key)
            .await
            .unwrap();
        let again = ensure_in(&org, &defs, &[], 1, None).await.unwrap();
        assert_eq!(again, Ensured::Waiting(vec!["ao_b".to_string()]));
        let job = db::scheduler::exists(&org, db::scheduler::TriggerModule::Alert, &key);
        assert!(job.await, "a row whose job is gone is saved again");
        with_schema(&org, "s_b").await;
        assert_eq!(
            ensure_in(&org, &defs, &[], 1, None).await.unwrap(),
            Ensured::Done
        );
        stored(&org, "s_b", "ao_b").await;
        let before = written(&org, a.id).await;
        assert_eq!(
            ensure_in(&org, &defs, &[], 1, None).await.unwrap(),
            Ensured::Done
        );
        assert_eq!(
            written(&org, a.id).await,
            before,
            "a second pass writes nothing"
        );
        let mut resized = defs.clone();
        resized[0].sql.push_str(" WHERE message IS NOT NULL");
        assert_eq!(
            ensure_in(&org, &resized, &[], 1, None).await.unwrap(),
            Ensured::Done
        );
        assert_eq!(
            stored(&org, "s_a", "ao_a").await.query_condition.sql,
            Some(resized[0].sql.clone()),
            "a changed definition is put under the same revision"
        );

        let changed = [def("ao_a", "s_a", "A2"), def("ao_b", "s_b", "B")];
        assert_eq!(
            ensure_in(&org, &changed, &[], 2, None).await.unwrap(),
            Ensured::Done
        );
        let a2 = stored(&org, "s_a", "ao_a").await;
        assert_eq!(
            (a2.id, a2.description.as_str()),
            (a.id, "A2"),
            "updated in place"
        );
        assert_ne!(
            written(&org, a.id).await,
            before,
            "a changed alert is saved"
        );
        let kept = [changed[0].clone()];
        assert_eq!(
            ensure_in(&org, &kept, &changed, 2, None).await.unwrap(),
            Ensured::Done
        );
        assert_eq!(
            stored(&org, "s_a", "ao_a").await.id,
            a.id,
            "the kept one stays"
        );
        let dropped = stored_ids(&org, &changed[1..]).await.unwrap();
        assert!(dropped.is_empty(), "one no longer returned is removed");

        remove_in(&org, &changed).await.unwrap();
        let left = stored_ids(&org, &changed).await.unwrap();
        assert!(left.is_empty(), "a rollback removes them: {left:?}");
        assert_eq!(
            ensure_in(&org, &changed, &[], 2, None).await.unwrap(),
            Ensured::Done
        );
        stored(&org, "s_a", "ao_a").await;

        // Alerts deleted by hand before a rollback still leave the mark the rollback must clear.
        let conn = get_orm_client_rw().await;
        for id in stored_ids(&org, &changed).await.unwrap() {
            alert::delete_by_id(conn, &org, id).await.unwrap();
        }
        assert!(left_in(&org, &changed).await.unwrap(), "the mark is work");
        remove_in(&org, &changed).await.unwrap();
        assert!(!left_in(&org, &changed).await.unwrap());
        assert_eq!(
            ensure_in(&org, &changed, &[], 2, None).await.unwrap(),
            Ensured::Done
        );
        stored(&org, "s_a", "ao_a").await;

        // A same-named alert without the health tag is a person's: never overwritten or removed.
        let folder = managed::folder(&org, HEALTH_FOLDER, FOLDER_DESCRIPTION);
        let folder = folder.await.unwrap();
        let mine = managed::alert_of(&def("ao_m", "s_a", "mine")).unwrap();
        let mine = alert::create(conn, &org, &folder, mine, false)
            .await
            .unwrap();
        let theirs = [def("ao_m", "s_a", "M")];
        let blocked = Ensured::Waiting(vec!["ao_m".to_string()]);
        assert_eq!(
            ensure_in(&org, &theirs, &[], 3, None).await.unwrap(),
            blocked
        );
        assert_eq!(stored(&org, "s_a", "ao_m").await.description, "mine");
        remove_in(&org, &theirs).await.unwrap();
        assert_eq!(stored(&org, "s_a", "ao_m").await.description, "mine");
        assert!(!left_in(&org, &theirs).await.unwrap());
        // Once the person's alert is gone, the next pass puts ours there.
        assert_eq!(
            ensure_in(&org, &theirs, &[], 3, None).await.unwrap(),
            blocked
        );
        alert::delete_by_id(conn, &org, mine.id.unwrap())
            .await
            .unwrap();
        assert_eq!(
            ensure_in(&org, &theirs, &[], 3, None).await.unwrap(),
            Ensured::Done
        );
        let ours = stored(&org, "s_a", "ao_m").await;
        assert_eq!(ours.description, "M");
        let before = written(&org, ours.id).await;
        assert_eq!(
            ensure_in(&org, &theirs, &[], 3, None).await.unwrap(),
            Ensured::Done
        );
        assert_eq!(
            written(&org, ours.id).await,
            before,
            "with no clash the mark holds"
        );
    }
}
