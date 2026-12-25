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

//! The Security source-silence check: one scheduler row per org, keyed by the org.

#[cfg(feature = "enterprise")]
mod delivery;

use config::{
    meta::triggers::{Trigger, TriggerModule, TriggerStatus},
    utils::time::{now_micros, second_micros},
};

/// Must equal ENT `silence::CHECK_EVERY_SECS`, which a test pins.
const CHECK_EVERY_SECS: i64 = 300;
const RUN_BUDGET_SECS: i64 = 60;
const WRITE_ALLOWANCE_SECS: i64 = 60;

/// Orgs whose row this node has already ensured, so a Sources listing costs no scheduler read.
static ENSURED: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<String>>> =
    std::sync::LazyLock::new(Default::default);

/// How long the scheduler keeps a run's claim alive: its budget plus room to write.
pub(super) fn claim_lifetime_secs() -> i64 {
    RUN_BUDGET_SECS + WRITE_ALLOWANCE_SECS
}

pub(super) async fn handle_triggers(
    trace_id: &str,
    mut trigger: Trigger,
) -> Result<(), anyhow::Error> {
    let budget = std::time::Duration::from_secs(RUN_BUDGET_SECS as u64);
    match tokio::time::timeout(budget, run(trace_id, &trigger)).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => log::error!("[source_silence] check failed for org={}: {e}", trigger.org),
        Err(_) => log::error!(
            "[source_silence] check for org={} went past its {RUN_BUDGET_SECS}s budget",
            trigger.org
        ),
    }
    trigger.status = TriggerStatus::Waiting;
    trigger.retries = 0;
    trigger.next_run_at = next_run_at(now_micros());
    if !infra::scheduler::complete_claim(trigger).await? {
        log::warn!("[source_silence] lost the claim; a later claim owns this run");
    }
    Ok(())
}

/// Creates the org's row once per node; a row that already exists is left as it is.
pub async fn ensure_trigger(org_id: &str) {
    if !cfg!(feature = "enterprise") || !first_ensure(org_id) {
        return;
    }
    match infra::scheduler::get(org_id, TriggerModule::SourceSilence, org_id).await {
        Ok(_) => {}
        Err(infra::errors::Error::DbError(infra::errors::DbError::KeyNotExists(_))) => {
            if let Err(e) = infra::scheduler::push(silence_trigger(org_id, now_micros())).await {
                log::debug!("[source_silence] org={org_id} row not created: {e}");
            }
        }
        Err(e) => {
            forget_ensure(org_id);
            log::warn!("[source_silence] org={org_id} row unreadable: {e}");
        }
    }
}

/// Keyed by the org, since an org has one check.
fn silence_trigger(org_id: &str, next_run_at: i64) -> Trigger {
    Trigger {
        org: org_id.to_string(),
        module: TriggerModule::SourceSilence,
        module_key: org_id.to_string(),
        next_run_at,
        status: TriggerStatus::Waiting,
        ..Default::default()
    }
}

fn next_run_at(now: i64) -> i64 {
    now.saturating_add(second_micros(CHECK_EVERY_SECS))
}

fn first_ensure(org_id: &str) -> bool {
    ENSURED
        .lock()
        .map(|mut seen| seen.insert(org_id.to_string()))
        .unwrap_or(true)
}

fn forget_ensure(org_id: &str) {
    if let Ok(mut seen) = ENSURED.lock() {
        seen.remove(org_id);
    }
}

#[cfg(not(feature = "enterprise"))]
async fn run(_trace_id: &str, _trigger: &Trigger) -> Result<(), anyhow::Error> {
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn run(trace_id: &str, trigger: &Trigger) -> Result<(), anyhow::Error> {
    use o2_enterprise::enterprise::security::sources::silence::{self, STATE_KEY, SilenceState};

    if claim_held_elsewhere().await {
        return Ok(());
    }
    let org_id = trigger.org.as_str();
    let settings =
        db::organization::read_org_setting(org_id, |s| s.security_source_silence.clone()).await?;
    if !settings.enabled {
        return Ok(());
    }
    let streams = delivery::security_sources(org_id);
    let inputs = delivery::inputs(org_id, &streams);
    let now = now_micros();
    let mut state = infra::table::kv_store::get_primary(org_id, STATE_KEY)
        .await?
        .map(|row| SilenceState::from_bytes(&row.value))
        .unwrap_or_default();
    let events = silence::check(&mut state, &inputs, now, settings.settle_us());
    let cfg = config::get_config();
    let held = infra::scheduler::keep_alive_claim(
        trigger,
        cfg.limit.alert_schedule_timeout,
        cfg.limit.report_schedule_timeout,
    )
    .await?;
    if !held {
        anyhow::bail!("lost the claim before saving the check");
    }
    // Saved before delivery, so a failed send is never repeated by the next check.
    infra::table::kv_store::set(org_id, STATE_KEY, &state.to_bytes()).await?;
    for event in &events {
        delivery::deliver(trace_id, org_id, &settings, event, now).await;
    }
    Ok(())
}

/// An unreadable claim runs the check: the lane runs only where startup won the election.
#[cfg(feature = "enterprise")]
async fn claim_held_elsewhere() -> bool {
    o2_enterprise::enterprise::super_cluster::kv::scheduler::claim_held_elsewhere()
        .await
        .unwrap_or_else(|e| {
            log::warn!("[source_silence] could not read the scheduler claim: {e}");
            None
        })
        .is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_row_is_keyed_by_the_org_and_re_arms_on_the_check_interval() {
        let row = silence_trigger("acme", 7);
        assert_eq!(
            (row.module, row.module_key.as_str(), row.next_run_at),
            (TriggerModule::SourceSilence, "acme", 7)
        );
        assert_eq!(next_run_at(0), second_micros(CHECK_EVERY_SECS));
        assert_eq!(claim_lifetime_secs(), 120);
        assert_eq!(
            CHECK_EVERY_SECS,
            o2_check_every_secs(),
            "OSS and ENT agree on the check interval"
        );
    }

    #[test]
    fn a_node_ensures_an_org_once_until_a_read_fails() {
        assert!(first_ensure("ensure_org"));
        assert!(!first_ensure("ensure_org"));
        forget_ensure("ensure_org");
        assert!(first_ensure("ensure_org"));
    }

    #[cfg(feature = "enterprise")]
    fn o2_check_every_secs() -> i64 {
        o2_enterprise::enterprise::security::sources::silence::CHECK_EVERY_SECS
    }

    #[cfg(not(feature = "enterprise"))]
    fn o2_check_every_secs() -> i64 {
        CHECK_EVERY_SECS
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_source_has_one_stable_siem_detection_and_its_runs_are_siem_rows() {
        use config::meta::self_reporting::usage::RunOutcome;
        use o2_enterprise::enterprise::security::sources::silence::{CadenceMode, SilenceEvent};

        use super::delivery::*;

        let a = silence_alert("acme", Some("cloudtrail"), "aws_cloudtrail", &[]);
        let again = silence_alert("acme", Some("cloudtrail"), "aws_cloudtrail", &[]);
        let other = silence_alert("acme", Some("vpc"), "aws_vpc_flow", &[]);
        let outage = silence_alert("acme", None, "", &[]);
        assert_eq!(a.get_unique_key(), again.get_unique_key());
        assert_ne!(a.get_unique_key(), other.get_unique_key());
        assert_ne!(a.get_unique_key(), outage.get_unique_key());
        assert!(config::meta::alerts::alert::is_siem_detection(
            a.context_attributes.as_ref()
        ));
        assert_eq!(a.name, "Source silence: cloudtrail");
        assert_eq!(outage.name, "Ingestion outage");

        let started = SilenceEvent::Started {
            stream: "cloudtrail".into(),
            source_type: "aws_cloudtrail".into(),
            last_data_us: 0,
            mode: CadenceMode::Learned,
            gap_minutes: 120,
        };
        let (row, firing) = event_row(&started, 3_600_000_000);
        assert!(firing);
        assert_eq!(row["silent_minutes"], 60);
        assert_eq!(row["expected_cadence"], "learned");

        let fired = run_row(&a, true, None, 5, Some(Err("down".into())));
        assert_eq!(fired.status, RunOutcome::NotifyFailed);
        assert_eq!(fired.siem, Some(true));
        assert_eq!(fired.severity.as_deref(), Some("medium"));
        assert!(fired.key.ends_with(&a.get_unique_key()));
        let recovered = run_row(&a, false, Some(2), 5, None);
        assert_eq!(recovered.status, RunOutcome::Normal);
        assert_eq!(recovered.cleared_firing_started_at, Some(2));
        assert_eq!(recovered.delivery_attempted, Some(false));
    }
}
