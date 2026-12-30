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

//! Delivery of source-silence episodes: a SIEM run row, a message and a case.

use std::sync::Arc;

use config::{
    meta::{
        alerts::{
            alert::{Alert, SIEM_ATTRIBUTE},
            recovery::RecoveryEvent,
        },
        self_reporting::usage::{RunOutcome, TriggerData, TriggerDataType},
        stream::{StreamSettings, StreamType},
    },
    utils::json::{Map, Value, json},
};
use o2_enterprise::enterprise::security::sources::{
    activity::Activity,
    selection::{is_internal_stream, source_reason},
    silence::{SilenceEvent, SilenceSettings, SourceInput},
};
use usage_reporting::publish_triggers_usage;

use crate::alerts::alert::{AlertError, AlertExt, NotificationOutcome};

/// How an event reaches its destinations: a firing opens an episode, a recovery resolves it.
#[derive(Debug, PartialEq)]
pub(super) enum Notice {
    Firing { episode_id: String },
    Recovery(Box<RecoveryEvent>),
}

/// One org's Security sources, with their settings, from the node's settings cache.
pub(super) fn security_sources(org_id: &str) -> Vec<(String, Arc<StreamSettings>)> {
    let prefix = format!("{org_id}/{}/", StreamType::Logs);
    infra::schema::list_stream_settings_keys(org_id)
        .into_iter()
        .filter_map(|key| {
            let name = key.strip_prefix(&prefix)?.to_string();
            let settings = infra::schema::get_stream_settings_atomic(&key)?;
            (source_reason(settings.security.as_ref()).is_some()
                && !is_internal_stream(org_id, &name))
            .then_some((name, settings))
        })
        .collect()
}

/// Stats are read from the node's cache, never by a search, so no user scope is involved.
pub(super) fn inputs<'a>(
    org_id: &str,
    streams: &'a [(String, Arc<StreamSettings>)],
) -> Vec<SourceInput<'a>> {
    streams
        .iter()
        .map(|(name, settings)| {
            let stats = infra::cache::stats::get_stream_stats(org_id, name, StreamType::Logs);
            SourceInput {
                stream: name,
                setting: settings.security.as_ref(),
                activity: Activity {
                    doc_num: stats.doc_num,
                    doc_time_max: stats.doc_time_max,
                },
            }
        })
        .collect()
}

/// A stable detection per source, so history and cases key on the source across episodes.
pub(super) fn silence_alert(
    org_id: &str,
    stream: Option<&str>,
    source_type: &str,
    destinations: &[String],
) -> Alert {
    let (name, level, key) = match stream {
        Some(stream) => (
            format!("Source silence: {stream}"),
            "medium",
            format!("{org_id}/{stream}"),
        ),
        None => ("Ingestion outage".to_string(), "high", org_id.to_string()),
    };
    let digest = md5::compute(format!("source_silence/{key}"));
    let attributes = [
        (SIEM_ATTRIBUTE, "true"),
        ("sigma_level", level),
        ("source_type", source_type),
        ("source_silence", "true"),
    ];
    // Built by assignment: `Alert` has private fields, so a struct literal cannot name the rest.
    let mut alert = Alert::default();
    alert.id = Some(svix_ksuid::Ksuid::new_raw(0, Some(digest.0.as_slice())));
    alert.name = name;
    alert.org_id = org_id.to_string();
    alert.stream_type = StreamType::Logs;
    alert.stream_name = stream.unwrap_or_default().to_string();
    alert.destinations = destinations.to_vec();
    alert.context_attributes = Some(
        attributes
            .into_iter()
            .filter(|(_, v)| !v.is_empty())
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
    );
    alert.description = "Raised by the Security source-silence check".to_string();
    alert.enabled = true;
    alert.creates_incident = true;
    alert
}

/// The row a destination and the case see for one event.
pub(super) fn event_row(event: &SilenceEvent, now: i64) -> (Map<String, Value>, bool) {
    let (value, firing) = match event {
        SilenceEvent::Started {
            stream,
            source_type,
            last_data_us,
            mode,
            gap_minutes,
        } => (
            json!({
                "status": "silent",
                "stream": stream,
                "source_type": source_type,
                "last_event_at": last_data_us,
                "silent_minutes": (now - last_data_us) / 60_000_000,
                "expected_cadence": mode,
                "expected_gap_minutes": gap_minutes,
            }),
            true,
        ),
        SilenceEvent::Recovered {
            stream,
            source_type,
            started_at_us,
            last_data_us,
        } => (
            json!({
                "status": "recovered",
                "stream": stream,
                "source_type": source_type,
                "silent_since": started_at_us,
                "last_event_at": last_data_us,
            }),
            false,
        ),
        SilenceEvent::OutageStarted { streams } => (
            json!({ "status": "silent", "streams": streams, "silent_sources": streams.len() }),
            true,
        ),
        SilenceEvent::OutageRecovered {
            streams,
            started_at_us,
        } => (
            json!({ "status": "recovered", "streams": streams, "silent_since": started_at_us }),
            false,
        ),
    };
    let mut row = value.as_object().cloned().unwrap_or_default();
    row.insert("_timestamp".to_string(), json!(now));
    (row, firing)
}

/// Sends the event, opens or joins its case on a start, and writes its SIEM run row.
pub(super) async fn deliver(
    trace_id: &str,
    org_id: &str,
    settings: &SilenceSettings,
    event: &SilenceEvent,
    now: i64,
) {
    let (stream, source_type, opened_at) = match event {
        SilenceEvent::Started {
            stream,
            source_type,
            ..
        } => (Some(stream.as_str()), source_type.as_str(), None),
        SilenceEvent::Recovered {
            stream,
            source_type,
            started_at_us,
            ..
        } => (
            Some(stream.as_str()),
            source_type.as_str(),
            Some(*started_at_us),
        ),
        SilenceEvent::OutageStarted { .. } => (None, "", None),
        SilenceEvent::OutageRecovered { started_at_us, .. } => (None, "", Some(*started_at_us)),
    };
    let alert = silence_alert(org_id, stream, source_type, &settings.destinations);
    let (row, firing) = event_row(event, now);
    if firing {
        open_case(&alert, &row, now).await;
    }
    let notice = notice_of(&alert, opened_at, now);
    let sent = send(trace_id, &alert, &row, now, notice).await;
    publish_triggers_usage(run_row(&alert, firing, opened_at, now, sent));
}

/// A start's episode is keyed by `now`, the start `check` stamps, so its recovery names it too.
pub(super) fn notice_of(alert: &Alert, opened_at: Option<i64>, now: i64) -> Notice {
    let episode = |at: i64| format!("{}/{at}", alert.get_unique_key());
    match opened_at {
        None => Notice::Firing {
            episode_id: episode(now),
        },
        Some(opened_at) => Notice::Recovery(Box::new(RecoveryEvent {
            org_id: alert.org_id.clone(),
            alert_id: alert.get_unique_key(),
            group_key: String::new(),
            episode_id: episode(opened_at),
            incident_id: None,
            opened_at,
            recovered_at: now,
            emitted_at: now,
            last_notified_level: None,
            group_labels: None,
            firing_started_at: Some(opened_at),
            reason: Default::default(),
            group_label_set: None,
            value: None,
        })),
    }
}

/// A send that reached some destinations but not others is still a failed delivery.
pub(super) fn sent_of(sent: Result<NotificationOutcome, AlertError>) -> Result<(), String> {
    match sent {
        Ok(outcome) if outcome.failed.is_empty() => Ok(()),
        Ok(outcome) if outcome.error_message.is_empty() => {
            Err(format!("not sent to {}", outcome.failed.join(", ")))
        }
        Ok(outcome) => Err(outcome.error_message),
        Err(e) => Err(e.to_string()),
    }
}

async fn open_case(alert: &Alert, row: &Map<String, Value>, now: i64) {
    if !crate::alerts::incidents::incidents_enabled() {
        return;
    }
    if let Err(e) = crate::alerts::incidents::correlate_alert_to_incident(
        alert,
        row,
        &[],
        now,
        None,
        None,
        None,
        None,
    )
    .await
    {
        log::error!(
            "[source_silence] org={} case for {} not opened: {e}",
            alert.org_id,
            alert.name
        );
    }
}

/// `None` when there was nothing to send to, else the send's error, if any.
async fn send(
    trace_id: &str,
    alert: &Alert,
    row: &Map<String, Value>,
    now: i64,
    notice: Notice,
) -> Option<Result<(), String>> {
    if alert.destinations.is_empty() {
        return None;
    }
    let sent = match notice {
        Notice::Firing { episode_id } => {
            let alert_id = alert.get_unique_key();
            pin_slack_thread(&alert_id, now);
            let sent = alert
                .send_notification(
                    trace_id,
                    std::slice::from_ref(row),
                    now,
                    None,
                    now,
                    None,
                    None,
                    None,
                    &[],
                    Some(episode_id),
                )
                .await;
            release_slack_thread(&alert_id);
            sent_of(sent)
        }
        Notice::Recovery(event) => {
            let sent = crate::alerts::alert::send_recovery_notification(alert, &event)
                .await
                .map_err(|e| e.to_string());
            both(sent, slack_recovery(alert, &event).await)
        }
    };
    Some(sent)
}

/// A Slack App thread is keyed by its firing's start, so the firing takes the episode's start.
pub(super) fn pin_slack_thread(alert_id: &str, opened_at: i64) {
    crate::alerts::slack_publish::pin_pending_start(alert_id, opened_at);
}

/// The synthetic alert has no state row to commit the start into, so the next episode starts anew.
pub(super) fn release_slack_thread(alert_id: &str) {
    crate::alerts::slack_publish::take_pending_start(alert_id, config::utils::time::now_micros());
}

/// The Slack App thread reply the destination recovery skips, sent as the recovery dispatcher does.
async fn slack_recovery(alert: &Alert, event: &RecoveryEvent) -> Result<(), String> {
    use crate::alerts::slack_publish::{QueueSink, send_recovered, slack_app_destinations};

    let slack = slack_app_destinations(&alert.org_id, &alert.destinations).await;
    send_recovered(&QueueSink, &slack, event)
        .await
        .map(|_| ())
        .map_err(|e| format!("Slack recovery reply not queued: {e}"))
}

fn both(a: Result<(), String>, b: Result<(), String>) -> Result<(), String> {
    match (a, b) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(e), Ok(())) | (Ok(()), Err(e)) => Err(e),
        (Err(a), Err(b)) => Err(format!("{a}; {b}")),
    }
}

pub(super) fn run_row(
    alert: &Alert,
    firing: bool,
    opened_at: Option<i64>,
    now: i64,
    sent: Option<Result<(), String>>,
) -> TriggerData {
    let status = match (&sent, firing) {
        (Some(Err(_)), true) => RunOutcome::NotifyFailed,
        (_, true) => RunOutcome::Firing,
        (_, false) => RunOutcome::Normal,
    };
    TriggerData {
        _timestamp: now,
        org: alert.org_id.clone(),
        module: TriggerDataType::Alert,
        key: format!("{}/{}", alert.name, alert.get_unique_key()),
        status,
        start_time: now,
        end_time: now,
        error: sent.as_ref().and_then(|s| s.clone().err()),
        delivery_attempted: Some(sent.is_some()),
        severity: alert
            .context_attributes
            .as_ref()
            .and_then(|a| a.get("sigma_level").cloned()),
        siem: Some(true),
        cleared_firing_started_at: (!firing).then_some(opened_at).flatten(),
        source_node: Some(config::cluster::LOCAL_NODE.name.clone()),
        ..Default::default()
    }
}
