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

//! Leader-only sweeps: lost escalation timers, week-ahead gaps, retention, app sign-out reminders.

use config::{
    cluster::LOCAL_NODE, meta::oncall::pairing::MobileSession, spawn_pausable_job,
    utils::time::now_micros,
};

/// A lost timer or an unsent page can wait a minute.
const INTERVAL_SECS: u64 = 60;

/// The walk reads every schedule in the deployment, against a seven-day horizon.
const COVERAGE_INTERVAL_SECS: u64 = 15 * 60;

/// A looping warning stops being read, so an unfixed gap waits for the next working day.
const COVERAGE_RENOTIFY_MICROS: i64 = 12 * 60 * 60 * 1_000_000;

/// Hourly is what makes the `DISTINCT` the sweep leans on affordable.
const RETENTION_INTERVAL_SECS: u64 = 60 * 60;

/// A reminder is due 14 days ahead, so an hour late costs nothing.
const SESSION_REMINDER_INTERVAL_SECS: u64 = 60 * 60;

const MICROS_PER_DAY: i64 = 24 * 60 * 60 * 1_000_000;

/// A guard, not a policy: `days * MICROS_PER_DAY` on an operator-typed `i64` overflows.
const MAX_RETENTION_DAYS: i64 = 3_650;

/// An unbounded batch defeats the point; a zero one makes the sweep a no-op that reads set.
const MAX_RETENTION_BATCH: u64 = 10_000;

/// `None` when retention is switched off, and never a cutoff in the future.
fn retention_cutoff(days: i64, now: i64) -> Option<i64> {
    if days <= 0 {
        return None;
    }
    Some(now - days.min(MAX_RETENTION_DAYS) * MICROS_PER_DAY)
}

fn retention_batch(configured: u64) -> u64 {
    configured.clamp(1, MAX_RETENTION_BATCH)
}

pub fn run() {
    if !LOCAL_NODE.is_scheduler() {
        log::debug!("[ONCALL_MAINTENANCE] not a scheduler node, skipping");
        return;
    }
    if !o2_enterprise::enterprise::common::config::get_config()
        .oncall
        .enabled
    {
        log::debug!("[ONCALL_MAINTENANCE] on-call is disabled, skipping");
        return;
    }

    log::info!("[ONCALL_MAINTENANCE] initialized with interval: {INTERVAL_SECS}s");

    spawn_pausable_job!("oncall_maintenance", INTERVAL_SECS, {
        // spawned on the operator flag alone, so a license granted or revoked later applies here
        if !o2_enterprise::enterprise::oncall::is_enabled() {
            continue;
        }
        if !is_leader().await {
            log::debug!("[ONCALL_MAINTENANCE] not leader, skipping this pass");
            continue;
        }

        if let Err(e) = sweep().await {
            log::error!("[ONCALL_MAINTENANCE] sweep failed: {e}");
        }
    });

    log::info!("[ONCALL_RETENTION] initialized with interval: {RETENTION_INTERVAL_SECS}s");

    // Separate jobs, not counters in one loop: a failed pass must not stop the others running.
    spawn_pausable_job!("oncall_retention", RETENTION_INTERVAL_SECS, {
        if !o2_enterprise::enterprise::oncall::is_enabled() {
            continue;
        }
        if !is_leader().await {
            log::debug!("[ONCALL_RETENTION] not leader, skipping this pass");
            continue;
        }

        if let Err(e) = retention_sweep(now_micros()).await {
            log::error!("[ONCALL_RETENTION] sweep failed: {e}");
        }
    });

    log::info!("[ONCALL_COVERAGE] initialized with interval: {COVERAGE_INTERVAL_SECS}s");

    spawn_pausable_job!("oncall_coverage", COVERAGE_INTERVAL_SECS, {
        if !o2_enterprise::enterprise::oncall::is_enabled() {
            continue;
        }
        if !is_leader().await {
            log::debug!("[ONCALL_COVERAGE] not leader, skipping this pass");
            continue;
        }

        if let Err(e) = coverage_sweep(now_micros()).await {
            log::error!("[ONCALL_COVERAGE] sweep failed: {e}");
        }
    });

    log::info!(
        "[ONCALL_SESSION_REMINDERS] initialized with interval: {SESSION_REMINDER_INTERVAL_SECS}s"
    );

    spawn_pausable_job!(
        "oncall_session_reminders",
        SESSION_REMINDER_INTERVAL_SECS,
        {
            if !o2_enterprise::enterprise::oncall::is_enabled() {
                continue;
            }
            if !is_leader().await {
                log::debug!("[ONCALL_SESSION_REMINDERS] not leader, skipping this pass");
                continue;
            }

            if let Err(e) = session_reminder_sweep(now_micros(), &remind_session).await {
                log::error!("[ONCALL_SESSION_REMINDERS] sweep failed: {e}");
            }
        }
    );
}

/// From the alert-manager set: the query set excludes the asking node, so sweeps never ran.
async fn is_leader() -> bool {
    crate::job::leader::is_alert_manager_leader().await
}

async fn sweep() -> Result<(), anyhow::Error> {
    let orgs = db::organization::list(None).await?;

    let mut changed = 0usize;
    for org in &orgs {
        // One org's failure must not stop the sweep: pages left abandoned is the worse outcome.
        match o2_enterprise::enterprise::oncall::escalation::reconcile_abandoned(
            &org.identifier,
            now_micros(),
        )
        .await
        {
            Ok(n) => changed += n,
            Err(e) => log::warn!(
                "[ONCALL_MAINTENANCE] reconcile failed for {}: {e}",
                org.identifier
            ),
        }
        if let Err(e) =
            openobserve_core::alerts::incidents::finish_owed_pages(&org.identifier).await
        {
            log::warn!(
                "[ONCALL_MAINTENANCE] pages owed in {} were not sent: {e}",
                org.identifier
            );
        }
    }

    if changed > 0 {
        log::info!(
            "[ONCALL_MAINTENANCE] swept {} orgs: {changed} abandoned records reconciled",
            orgs.len()
        );
    }
    Ok(())
}

/// Prunes `oncall_response_events` only: prior causes live on `oncall_responses` and must stay.
async fn retention_sweep(now: i64) -> Result<(), anyhow::Error> {
    let cfg = &o2_enterprise::enterprise::common::config::get_config().oncall;
    let Some(cutoff) = retention_cutoff(cfg.event_retention_days, now) else {
        log::debug!("[ONCALL_RETENTION] retention is switched off; skipping");
        return Ok(());
    };
    let (records, events) = infra::table::oncall_responses::prune_events(
        cutoff,
        retention_batch(cfg.event_retention_batch),
    )
    .await?;
    if events > 0 {
        log::info!(
            "[ONCALL_RETENTION] pruned {events} timeline rows from {records} records closed              before {cutoff}"
        );
    }
    Ok(())
}

/// Per-node and in-memory: the sweep is leader-only, so losing the map costs one extra warning.
static LAST_WARNED: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<(String, String), i64>>,
> = std::sync::LazyLock::new(Default::default);

/// Whether this team's gap is due to be reported again.
fn due_to_warn(org_id: &str, team_id: &str, now: i64) -> bool {
    let Ok(mut seen) = LAST_WARNED.lock() else {
        // A poisoned lock must not silence the one warning that matters most.
        return true;
    };
    let key = (org_id.to_string(), team_id.to_string());
    match seen.get(&key) {
        Some(at) if now - *at < COVERAGE_RENOTIFY_MICROS => false,
        _ => {
            seen.insert(key, now);
            true
        }
    }
}

async fn coverage_sweep(now: i64) -> Result<(), anyhow::Error> {
    use o2_enterprise::enterprise::oncall::service;

    let orgs = db::organization::list(None).await?;
    let mut found = 0usize;

    for org in &orgs {
        // the tick checks the license; an org's contract can still leave on-call out
        if !o2_enterprise::enterprise::oncall::is_enabled_for(&org.identifier) {
            continue;
        }
        let gaps = match service::coverage_gaps_ahead(
            &org.identifier,
            now,
            service::COVERAGE_HORIZON_MICROS,
        )
        .await
        {
            Ok(gaps) => gaps,
            // One org's failure must not stop the rest: an uncovered team is the worse outcome.
            Err(e) => {
                log::warn!("[ONCALL_COVERAGE] could not walk {}: {e}", org.identifier);
                continue;
            }
        };

        for gap in gaps {
            found += 1;
            // Counted outside the cooldown, or the gauge would read as fixed for twelve hours.
            config::metrics::oncall::coverage_gap(&org.identifier, "sweep");
            if !due_to_warn(&org.identifier, &gap.team.id, now) {
                continue;
            }
            log::warn!(
                "[ONCALL_COVERAGE] {}/{} pages nobody from {} — a page raised then would reach no one",
                org.identifier,
                gap.team.name,
                gap.at
            );
            warn_about(&org.identifier, &gap, now).await;
        }
    }

    if found > 0 {
        log::info!(
            "[ONCALL_COVERAGE] swept {} orgs: {found} team(s) with a gap in the next 7 days",
            orgs.len()
        );
    }
    Ok(())
}

/// Non-fatal throughout: an SMTP failure must not stop the walk finding the next team.
async fn warn_about(
    org_id: &str,
    gap: &o2_enterprise::enterprise::oncall::service::CoverageGap,
    now: i64,
) {
    use o2_enterprise::enterprise::oncall::notify::{self, Notifier};

    let audience = match o2_enterprise::enterprise::oncall::service::coverage_gap_audience(
        org_id,
        &gap.team.id,
    )
    .await
    {
        Ok(a) if !a.is_empty() => a,
        Ok(_) => {
            // Nobody to tell is itself the finding.
            log::warn!(
                "[ONCALL_COVERAGE] {org_id}/{} has a coverage gap and nobody to warn about it",
                gap.team.name
            );
            return;
        }
        Err(e) => {
            log::warn!("[ONCALL_COVERAGE] could not work out who to warn for {org_id}: {e}");
            return;
        }
    };

    let schedule_url =
        notify::team_schedule_url(&config::get_config().common.web_url, org_id, &gap.team.id);
    let rendered = notify::render_coverage_gap_ahead(
        &gap.team.name,
        gap.at,
        gap.hours_away(now),
        &schedule_url,
    );
    for recipient in audience {
        let addressed = notify::Addressed {
            page: notify::Page {
                org_id: org_id.to_string(),
                response_id: String::new(),
                team_name: gap.team.name.clone(),
                title: "coverage gap".to_string(),
                priority: config::meta::alerts::priority::AlertPriority::P3,
                reason: "you are on this team".to_string(),
                detail_url: schedule_url.clone(),
                // No alert behind this one, so no runbook to follow.
                runbook_url: None,
                investigation: vec![],
                requested_by: None,
                run: None,
                state: config::meta::oncall::ResponseState::Triggered,
                stage: o2_enterprise::enterprise::oncall::sender::OnCallStage::CoverageGap,
            },
            recipient: recipient.clone(),
            channel: config::meta::oncall::Channel::Email,
            // A warning that a page would not arrive is not a page, so there is nothing to ack.
            ack_url: None,
            phone: None,
            voice_ack_url: None,
        };
        if let Err(e) = notify::EmailNotifier.send(&addressed, &rendered).await {
            log::warn!("[ONCALL_COVERAGE] could not warn {recipient} about {org_id}: {e}");
        }
    }
}

/// Claims, then `send`s, each due reminder (MD-12). [weak: claimed first; a failed send is lost]
async fn session_reminder_sweep(
    now: i64,
    send: &impl AsyncFn(&str, &MobileSession) -> Result<(), anyhow::Error>,
) -> Result<(), anyhow::Error> {
    use config::meta::oncall::pairing::REMINDER_BEFORE_MICROS;
    use infra::table::mobile_sessions;

    let mut claimed = 0usize;
    for (session, reminded_for) in
        mobile_sessions::list_ending(now, now + REMINDER_BEFORE_MICROS).await?
    {
        // One session's failure must not stop the rest from being reminded.
        let org_id = match mobile_sessions::claim_reminder(&session, reminded_for, now).await {
            Ok(Some(org_id)) => org_id,
            Ok(None) => continue,
            Err(e) => {
                log::warn!(
                    "[ONCALL_SESSION_REMINDERS] could not claim session {}: {e}",
                    session.id
                );
                continue;
            }
        };
        claimed += 1;
        // Already claimed, so an SMTP outage never mails hourly (Q1).
        if let Err(e) = send(&org_id, &session).await {
            log::warn!(
                "[ONCALL_SESSION_REMINDERS] could not email {} about session {}: {e}",
                session.user_email,
                session.id
            );
        }
    }

    if claimed > 0 {
        log::info!("[ONCALL_SESSION_REMINDERS] claimed {claimed} sign-out reminder(s)");
    }
    Ok(())
}

/// Emails `session`'s person that it signs out at its refresh expiry.
async fn remind_session(org_id: &str, session: &MobileSession) -> Result<(), anyhow::Error> {
    use o2_enterprise::enterprise::oncall::{
        notify::{self, Notifier},
        sender::OnCallStage,
    };

    let web_url = notify::web_root();
    let rendered = notify::render_session_expiring(
        org_id,
        &session.device_name,
        session.refresh_expires_at,
        &web_url,
    );
    let addressed = notify::Addressed {
        page: notify::Page {
            org_id: org_id.to_string(),
            response_id: String::new(),
            team_name: String::new(),
            title: "session reminder".to_string(),
            priority: config::meta::alerts::priority::AlertPriority::P3,
            reason: "your OpenObserve app session on a device ends soon".to_string(),
            detail_url: web_url,
            runbook_url: None,
            investigation: vec![],
            requested_by: None,
            run: None,
            state: config::meta::oncall::ResponseState::Triggered,
            stage: OnCallStage::DeviceNotice,
        },
        recipient: session.user_email.clone(),
        channel: config::meta::oncall::Channel::Email,
        // A notice, not a page, so there is nothing to acknowledge.
        ack_url: None,
        phone: None,
        voice_ack_url: None,
    };
    notify::EmailNotifier.send(&addressed, &rendered).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_the_cutoff_is_the_window_behind_now() {
        let now = 1_000 * MICROS_PER_DAY;
        assert_eq!(
            retention_cutoff(90, now),
            Some(now - 90 * MICROS_PER_DAY),
            "a record closed inside the window keeps its timeline"
        );
    }

    /// An operator who keeps everything gets a no-op sweep, not a default picked for them.
    #[test]
    fn test_zero_or_negative_switches_the_sweep_off() {
        let now = 1_000 * MICROS_PER_DAY;
        assert_eq!(retention_cutoff(0, now), None);
        assert_eq!(retention_cutoff(-1, now), None);
        assert_eq!(retention_cutoff(i64::MIN, now), None);
    }

    /// An overflowed cutoff deletes everything once, and that is not recoverable.
    #[test]
    fn test_an_absurd_window_cannot_overflow_into_deleting_everything() {
        let now = 1_000 * MICROS_PER_DAY;
        let cutoff = retention_cutoff(i64::MAX, now).expect("a huge window is still a window");
        assert!(
            cutoff < now,
            "the cutoff must stay in the past, not wrap into the future"
        );
        assert_eq!(cutoff, now - MAX_RETENTION_DAYS * MICROS_PER_DAY);
    }

    /// A cutoff in the future deletes the timeline of the page most likely to be read.
    #[test]
    fn test_the_cutoff_is_never_in_the_future() {
        for days in [1, 7, 90, 365, MAX_RETENTION_DAYS, i64::MAX] {
            let now = 10_000 * MICROS_PER_DAY;
            assert!(retention_cutoff(days, now).unwrap() < now, "{days}");
        }
    }

    #[test]
    fn test_the_batch_is_clamped_into_something_that_bounds_and_progresses() {
        assert_eq!(retention_batch(0), 1, "a pass must make progress");
        assert_eq!(retention_batch(500), 500);
        assert_eq!(retention_batch(u64::MAX), MAX_RETENTION_BATCH);
    }

    /// The sweep's [weak] tag: a failed send is not retried, since the claim already stands (Q1).
    #[tokio::test]
    async fn test_a_failed_reminder_send_is_not_retried() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        use config::meta::oncall::{PushDevice, pairing::SessionDevice};
        use infra::table::{mobile_sessions, oncall_push_devices};

        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return;
        }
        std::fs::create_dir_all(&config::get_config().common.data_db_dir).unwrap();
        infra::db_init().await.unwrap();
        infra::table::migrate().await.unwrap();

        let tag = now_micros();
        let device = SessionDevice {
            install_id: format!("i_{tag}"),
            device_name: "Pixel 8".into(),
            platform: 2,
            device_public_key: "k".into(),
        };
        let owner = format!("ana_{tag}@o2.ai");
        let (access, refresh) = (format!("o2m.{tag}"), format!("o2mr.{tag}"));
        let session =
            MobileSession::issue(&format!("s_{tag}"), &owner, &device, &access, &refresh, tag);
        let id = mobile_sessions::issue_for_login(&session, tag)
            .await
            .unwrap();
        oncall_push_devices::upsert_own(&PushDevice {
            id: format!("d_{tag}"),
            org_id: format!("acme_{tag}"),
            user_email: owner.clone(),
            install_id: device.install_id.clone(),
            session_id: Some(id.clone()),
            platform: 2,
            device_type: "phone".into(),
            push_token: format!("tok_{tag}"),
            payload_key: "plain:k".into(),
            device_public_key: "k".into(),
            device_name: "Pixel 8".into(),
            os_version: None,
            app_version: None,
            sound: "default".into(),
            ring_through: 1,
            critical_alerts: true,
            health: None,
            enabled: true,
            verified_at: Some(tag),
            disabled_reason: None,
            last_seen_at: Some(tag),
            created_at: tag,
            updated_at: tag,
        })
        .await
        .unwrap();

        let tries = AtomicUsize::new(0);
        let send = async |_org: &str, s: &MobileSession| {
            if s.id == id {
                tries.fetch_add(1, Ordering::SeqCst);
            }
            Err(anyhow::anyhow!("smtp down"))
        };
        let expiry = session.refresh_expires_at;
        let now = expiry - 3 * MICROS_PER_DAY;
        session_reminder_sweep(now, &send).await.unwrap();
        session_reminder_sweep(now, &send).await.unwrap();

        assert_eq!(tries.load(Ordering::SeqCst), 1, "one send, never retried");
        let reminded_for = mobile_sessions::list_ending(now, expiry)
            .await
            .unwrap()
            .into_iter()
            .find(|(s, _)| s.id == id)
            .and_then(|(_, reminded_for)| reminded_for);
        assert_eq!(reminded_for, Some(expiry));
    }
}
