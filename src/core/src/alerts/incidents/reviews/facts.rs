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

use std::collections::HashSet;

use config::meta::alerts::{
    incidents::{IncidentEvent, IncidentEventType as Event},
    recovery::{RecoveryCondition, Verdict},
    reviews::{
        ImpactFacts, Review, ReviewPolicy, ReviewSections, ReviewTimelineEntry, build_impact,
        utc_time,
    },
};
use infra::{
    db::get_orm_client_rw,
    table::{
        entity::{
            alert_incidents::Model as Incident, incident_recovery_checks::Model as Check,
            incident_reviews::Model,
        },
        incident_contexts::{self, Metadata},
        incident_events,
    },
};
use serde::Deserialize;

const CONTEXT_PREFIX: &str = "Context attached · ";
const RESTRICTED_CONTEXT: &str = "Restricted context";

#[derive(Deserialize)]
struct Sample {
    ts: i64,
    verdict: Verdict,
    cv: u64,
}

pub(super) fn required(incident: &Incident, policy: &ReviewPolicy) -> bool {
    policy.required_severities.contains(&incident.severity)
        && !(incident.customer_impact.as_deref() == Some("none")
            && matches!(
                incident.resolution_cause.as_deref(),
                Some("noisy_threshold" | "data_or_ingestion_issue" | "expected_or_maintenance")
            ))
}

pub(super) fn sections(
    incident: &Incident,
    events: &[IncidentEvent],
    checks: &[Check],
) -> ReviewSections {
    let declared_at = events.iter().find_map(|event| {
        matches!(event.event_type, Event::Declared { .. }).then_some(event.timestamp)
    });
    let first_fix = events
        .iter()
        .filter_map(|event| {
            matches!(event.event_type, Event::FixApplied { .. }).then_some(event.timestamp)
        })
        .min()
        .or(incident.fix_applied_at);
    let owned = events
        .iter()
        .filter_map(|event| match &event.event_type {
            Event::Acknowledged { .. } => Some(event.timestamp),
            Event::AssignmentChanged {
                to: Some(_), role, ..
            } if role.as_deref() != Some("comms") => Some(event.timestamp),
            _ => None,
        })
        .min()
        .or(incident.acknowledged_at);
    let pass_window_secs = checks
        .iter()
        .filter(|check| Some(check.attempt_id.as_str()) == incident.fix_attempt_id.as_deref())
        .map(|check| check.pass_window_secs)
        .max();
    ReviewSections {
        impact: build_impact(&ImpactFacts {
            availability: incident.customer_impact.as_deref(),
            headline: incident.impact_headline.as_deref(),
            start: incident.impact_start_at.or(Some(incident.first_alert_at)),
            detected_or_declared: declared_at.unwrap_or(incident.first_alert_at),
            declared: declared_at.is_some(),
            owned,
            end: incident.impact_end_at,
            verified: incident.mitigated_at,
            opened: incident.first_opened_at,
            first_fix,
            pass_window_secs,
        }),
        trigger: reviewed_trigger(incident).unwrap_or_default(),
        ..ReviewSections::default()
    }
}

pub(super) fn reviewed_trigger(incident: &Incident) -> Option<String> {
    let (who, at) = incident
        .cause_reviewed_by
        .as_ref()
        .zip(incident.cause_reviewed_at)?;
    let sentence = incident
        .cause_line
        .as_deref()
        .filter(|sentence| !sentence.is_empty())?;
    Some(format!(
        "{sentence}\n\nReviewed by {who} · {}",
        utc_time(at)
    ))
}

pub(super) fn cause_sentence(trigger: &str) -> &str {
    let line = trigger
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default();
    line.match_indices(['.', '!', '?'])
        .find_map(|(at, punctuation)| {
            let end = at + punctuation.len();
            line[end..]
                .starts_with(char::is_whitespace)
                .then_some(&line[..end])
        })
        .unwrap_or(line)
}

pub(super) fn timeline(
    incident: &Incident,
    events: &[IncidentEvent],
    contexts: &[Metadata],
    checks: &[Check],
) -> Vec<ReviewTimelineEntry> {
    let mut timeline: Vec<_> = events
        .iter()
        .filter_map(|event| timeline_event(event, contexts))
        .collect();
    if let Some(at) = incident.resolved_at
        && !events.iter().any(|event| {
            event.timestamp == at && matches!(event.event_type, Event::Resolved { .. })
        })
    {
        timeline.push(entry(at, "key_moment", "Incident resolved".into(), None));
    }
    for check in checks {
        let samples: Vec<Sample> = serde_json::from_str(&check.recent_samples).unwrap_or_default();
        timeline.extend(samples.into_iter().filter_map(|sample| {
            (sample.verdict == Verdict::Pass).then(|| {
                entry(
                    sample.ts,
                    "recovery",
                    format!("Recovery check passed · condition v{}", sample.cv),
                    None,
                )
            })
        }));
    }
    timeline.sort_by_key(|event| event.at);
    timeline
}

pub(super) fn blameless_warnings(row: &Model, sections: &ReviewSections) -> Vec<String> {
    let approvers: Vec<String> = serde_json::from_str(&row.approvers).unwrap_or_default();
    let people: Vec<_> = std::iter::once(&row.author_email)
        .chain(&approvers)
        .filter_map(|email| email.split_once('@').map(|(local, _)| local.to_lowercase()))
        .flat_map(|local| {
            local
                .split(['.', '_', '-'])
                .filter(|name| name.len() > 2)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .collect();
    let cause = sections
        .trigger
        .split("\n\nReviewed by ")
        .next()
        .unwrap_or_default();
    let flagged = std::iter::once(("trigger", cause))
        .chain(
            sections
                .contributing
                .iter()
                .map(|text| ("contributing", text.as_str())),
        )
        .filter_map(|(section, text)| contains_person(text, &people).then_some(section));
    let mut warnings: Vec<_> = flagged
        .map(|section| format!("{section} may name a person. Describe conditions and decisions."))
        .collect();
    warnings.dedup();
    warnings
}

pub(super) async fn mask_context_metadata(
    org: &str,
    principal: Option<&str>,
    contexts: &mut [Metadata],
) {
    for context in contexts {
        if !context_readable(org, principal.unwrap_or(&context.created_by), context).await {
            context.title = RESTRICTED_CONTEXT.into();
        }
    }
}

pub(super) async fn mask_unreadable_titles(org: &str, principal: &str, review: &mut Review) {
    let entries = review.timeline.iter_mut().chain(
        review
            .published_body
            .iter_mut()
            .flat_map(|body| &mut body.timeline),
    );
    let titles: Vec<_> = entries
        .filter(|entry| entry.text.starts_with(CONTEXT_PREFIX))
        .collect();
    if titles.is_empty() {
        return;
    }
    let db = get_orm_client_rw().await;
    let (events, contexts) = tokio::join!(
        incident_events::get_with(db, org, &review.incident_id),
        incident_contexts::list_metadata(db, org, &review.incident_id),
    );
    let (events, readable) = match (events, contexts) {
        (Ok(events), Ok(contexts)) => {
            let mut readable = HashSet::new();
            for context in contexts {
                if context_readable(org, principal, &context).await {
                    readable.insert(context.id);
                }
            }
            (events, readable)
        }
        (Err(error), _) | (_, Err(error)) => {
            log::warn!(
                "[Incidents] Could not authorize review context titles for {org}/{}: {error}",
                review.incident_id
            );
            (Vec::new(), HashSet::new())
        }
    };
    for entry in titles {
        if !attachment_id(entry, &events).is_some_and(|id| readable.contains(id)) {
            entry.text = format!("{CONTEXT_PREFIX}{RESTRICTED_CONTEXT}");
        }
    }
}

#[cfg(feature = "enterprise")]
async fn context_readable(org: &str, principal: &str, context: &Metadata) -> bool {
    super::super::declare::context_source_readable(org, principal, &context.target, &context.kind)
        .await
}

#[cfg(not(feature = "enterprise"))]
async fn context_readable(_org: &str, _principal: &str, _context: &Metadata) -> bool {
    false
}

fn attachment_id<'a>(entry: &ReviewTimelineEntry, events: &'a [IncidentEvent]) -> Option<&'a str> {
    let mut matches = events.iter().filter_map(|event| {
        if event.timestamp == entry.at
            && entry.source_event.is_none_or(|seq| event.seq == seq)
            && let Event::ContextAttached { context_id, .. } = &event.event_type
        {
            Some(context_id.as_str())
        } else {
            None
        }
    });
    let attachment = matches.next()?;
    matches.next().is_none().then_some(attachment)
}

fn timeline_event(event: &IncidentEvent, contexts: &[Metadata]) -> Option<ReviewTimelineEntry> {
    let (kind, text) = match &event.event_type {
        Event::Created => ("detection", "Incident opened".into()),
        Event::Declared { .. } => ("detection", "Incident declared".into()),
        Event::Alert { alert_name, .. } => ("detection", format!("Alert fired · {alert_name}")),
        Event::Acknowledged { .. } => ("diagnosis", "Incident acknowledged".into()),
        Event::Resolved { .. } => ("key_moment", "Incident resolved".into()),
        Event::Reopened { .. } => ("key_moment", "Incident reopened".into()),
        Event::FixApplied { summary, .. } => ("mitigation", format!("Fix recorded · {summary}")),
        Event::FixRetracted { .. } => ("mitigation", "Fix retracted".into()),
        Event::RecoveryVerified { .. } => ("recovery", "Recovery verified".into()),
        Event::RecoveryRelapsed { .. } => ("recovery", "Recovery relapsed".into()),
        Event::RecoveryConditionChanged {
            old, new, actor, ..
        } => (
            "recovery",
            format!(
                "Recovery condition changed by {actor}: {} → {}",
                condition(old),
                condition(new),
            ),
        ),
        Event::ContextAttached { context_id, .. } => {
            let title = contexts
                .iter()
                .find(|context| context.id == *context_id)
                .map_or(RESTRICTED_CONTEXT, |context| context.title.as_str());
            ("diagnosis", format!("{CONTEXT_PREFIX}{title}"))
        }
        Event::CauseReviewed { .. } => ("diagnosis", "Cause reviewed".into()),
        _ => return None,
    };
    Some(entry(
        event.timestamp,
        kind,
        text,
        (event.seq > 0).then_some(event.seq),
    ))
}

fn condition(condition: &RecoveryCondition) -> String {
    format!(
        "recovery threshold {}, alert threshold {}, effect after {}s, volume floor {}%",
        condition.recover_threshold,
        condition.alert_threshold,
        condition.expect_effect_secs,
        condition.volume_floor_pct,
    )
}

fn entry(at: i64, kind: &str, text: String, source_event: Option<i64>) -> ReviewTimelineEntry {
    ReviewTimelineEntry {
        at,
        kind: kind.into(),
        text,
        source_event,
        evidence_ref: None,
    }
}

fn contains_person(text: &str, people: &[String]) -> bool {
    text.split_whitespace().any(|word| {
        let word = word.trim_matches(|c: char| !c.is_alphanumeric() && c != '@');
        config::utils::str::is_valid_email(word)
            || people.iter().any(|name| word.eq_ignore_ascii_case(name))
    })
}
