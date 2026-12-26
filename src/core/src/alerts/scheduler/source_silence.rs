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

/// Deliveries started at once, so one stalled destination leaves the rest of a check sent.
#[cfg(feature = "enterprise")]
const DELIVERIES_IN_FLIGHT: usize = 16;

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

/// Creates a missing row and offers it to peer regions, so the claim-holding region has one.
pub async fn ensure_trigger(org_id: &str) -> Result<(), String> {
    if !cfg!(feature = "enterprise") {
        return Ok(());
    }
    ensure_with(
        || infra::scheduler::get(org_id, TriggerModule::SourceSilence, org_id),
        || db::scheduler::push(silence_trigger(org_id, now_micros())),
    )
    .await
    .inspect_err(|e| log::warn!("[source_silence] org={org_id}: {e}"))
}

/// Offers the org's row to every region even when this one has it, for a check just turned on.
pub async fn arm_everywhere(org_id: &str) -> Result<(), String> {
    if !cfg!(feature = "enterprise") {
        return Ok(());
    }
    db::scheduler::push(silence_trigger(org_id, now_micros()))
        .await
        .map_err(|e| format!("the silence check could not be scheduled: {e}"))
}

async fn ensure_with<G, GF, P, PF>(get: G, push: P) -> Result<(), String>
where
    G: FnOnce() -> GF,
    GF: std::future::Future<Output = infra::errors::Result<Trigger>>,
    P: FnOnce() -> PF,
    PF: std::future::Future<Output = infra::errors::Result<()>>,
{
    match get().await {
        Ok(_) => Ok(()),
        Err(infra::errors::Error::DbError(infra::errors::DbError::KeyNotExists(_))) => push()
            .await
            .map_err(|e| format!("the silence check could not be scheduled: {e}")),
        Err(e) => Err(format!("the silence check's job is unreadable: {e}")),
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
    deliver_all(&events, |event| {
        delivery::deliver(trace_id, org_id, &settings, event, now)
    })
    .await;
    Ok(())
}

/// Every event's delivery starts before any can use up the check's budget.
#[cfg(feature = "enterprise")]
async fn deliver_all<'a, E, F, Fut>(events: &'a [E], send: F)
where
    F: FnMut(&'a E) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    use futures::StreamExt;

    futures::stream::iter(events)
        .for_each_concurrent(DELIVERIES_IN_FLIGHT, send)
        .await;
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

    #[tokio::test]
    async fn a_failed_create_is_retried_and_only_a_missing_row_is_created() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        use infra::errors::{DbError, Error};

        let (gets, pushes) = (AtomicUsize::new(0), AtomicUsize::new(0));
        let missing = || async {
            gets.fetch_add(1, Ordering::SeqCst);
            Err(Error::DbError(DbError::KeyNotExists("k".into())))
        };
        let down = || async {
            pushes.fetch_add(1, Ordering::SeqCst);
            Err(Error::Message("db".into()))
        };
        assert!(ensure_with(missing, down).await.is_err());
        let up = || async {
            pushes.fetch_add(1, Ordering::SeqCst);
            Ok(())
        };
        assert_eq!(ensure_with(missing, up).await, Ok(()));
        assert_eq!(
            (gets.load(Ordering::SeqCst), pushes.load(Ordering::SeqCst)),
            (2, 2),
            "the failed create was not remembered"
        );
        let found = || async { Ok(silence_trigger("acme", 1)) };
        assert_eq!(ensure_with(found, up).await, Ok(()));
        assert_eq!(pushes.load(Ordering::SeqCst), 2, "an existing row is left");
        let unreadable = || async { Err(Error::Message("down".into())) };
        assert!(ensure_with(unreadable, up).await.is_err());
    }

    #[test]
    fn the_row_is_offered_to_peer_regions_since_only_the_claim_holder_runs_it() {
        let text = include_str!("source_silence.rs");
        let code = &text[..text.find("#[cfg(test)]").unwrap()];
        assert!(!code.contains(concat!("infra::scheduler::", "push(")));
        assert_eq!(code.matches("db::scheduler::push(").count(), 2);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_stalled_delivery_leaves_the_others_sent() {
        let sent = std::sync::Mutex::new(Vec::new());
        let events: [&'static str; 2] = ["stalls", "quick"];
        let sent = &sent;
        let deliver = |event: &'static str| async move {
            if event == "stalls" {
                std::future::pending::<()>().await;
            }
            sent.lock().unwrap().push(event);
        };
        let budget = std::time::Duration::from_millis(50);
        let all = tokio::time::timeout(budget, deliver_all(&events, |e| deliver(e))).await;
        assert!(all.is_err(), "the budget ended the stalled one");
        assert_eq!(*sent.lock().unwrap(), ["quick"]);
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

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_recovery_resolves_the_episode_its_start_opened() {
        use super::delivery::*;

        let alert = silence_alert(
            "acme",
            Some("cloudtrail"),
            "aws_cloudtrail",
            &["ops".into()],
        );
        let Notice::Firing { episode_id } = notice_of(&alert, None, 10) else {
            panic!("a start fires");
        };
        let Notice::Recovery(event) = notice_of(&alert, Some(10), 99) else {
            panic!("a recovery resolves");
        };
        assert_eq!(event.episode_id, episode_id);
        assert_eq!((event.opened_at, event.recovered_at), (10, 99));
        assert_eq!(event.alert_id, alert.get_unique_key());
        let Notice::Firing { episode_id: next } = notice_of(&alert, None, 200) else {
            panic!("a start fires");
        };
        assert_ne!(next, episode_id, "a new episode is a new incident");
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_send_that_missed_a_destination_is_a_failed_delivery() {
        use super::delivery::sent_of;
        use crate::alerts::alert::NotificationOutcome;

        let all = NotificationOutcome {
            succeeded: vec!["ops".into()],
            attempted: true,
            ..Default::default()
        };
        assert_eq!(sent_of(Ok(all.clone())), Ok(()));
        let partial = NotificationOutcome {
            failed: vec!["pager".into()],
            error_message: "bad".into(),
            ..all.clone()
        };
        assert_eq!(sent_of(Ok(partial)), Err("bad".to_string()));
        let silent = NotificationOutcome {
            failed: vec!["pager".into()],
            ..all
        };
        assert_eq!(sent_of(Ok(silent)), Err("not sent to pager".to_string()));
    }
}
