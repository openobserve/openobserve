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

use std::collections::{HashMap, HashSet};

use axum::{http::HeaderMap, response::Response};
use common::meta::incidents_v2::incidents_v2_enabled;
use config::meta::alerts::{
    incidents::{IncidentEvent, IncidentEventType, IncidentLink, LinkKind},
    similarity::{
        PastFix, SIMILAR_INCIDENT_LIMIT, SimilarIncident, SimilarIncidentKind, reviewed_cause,
        reviewed_cause_text,
    },
};
use infra::{
    db::get_orm_client_rw,
    table::{
        alert_incidents, entity::alert_incidents::Model as Incident, incident_events, rca_fence,
    },
};

use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse,
    request::security::{
        self,
        rca_scope::{self, RcaCaller},
    },
};

struct VisibleLink<'a> {
    incident: Incident,
    link: &'a IncidentLink,
    score: f64,
}

pub(super) async fn select_links(
    org: &str,
    incident: &str,
    viewer: &str,
    caller: &RcaCaller,
    links: &[IncidentLink],
) -> Result<Vec<IncidentLink>, Response> {
    Ok(visible_links(org, incident, viewer, caller, links)
        .await?
        .into_iter()
        .map(|row| row.link.clone())
        .collect())
}

pub(super) async fn incidents(
    org: &str,
    incident: &str,
    viewer: &str,
    caller: &RcaCaller,
    links: &[IncidentLink],
) -> Result<Vec<SimilarIncident>, Response> {
    let visible = visible_links(org, incident, viewer, caller, links).await?;
    let mut results = Vec::with_capacity(visible.len());
    for row in visible {
        results.push(project(row).await?);
    }
    Ok(results)
}

pub(super) async fn record_history(
    org: &str,
    viewer: &str,
    caller: &RcaCaller,
    headers: &HeaderMap,
    similar: &mut Vec<SimilarIncident>,
) -> Result<(), Response> {
    let RcaCaller::Bound { run_id, .. } = caller else {
        return Ok(());
    };
    if similar.is_empty() {
        return Ok(());
    }
    let forbidden = || MetaHttpResponse::forbidden("The brief's access changed during the read");
    let session = headers
        .get(rca_scope::ASSISTANT_SESSION_HEADER)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(forbidden)?;
    let mut changed = HashSet::new();
    for other in similar.iter() {
        if rca_fence::record_incident_history_read(org, run_id, session, &other.incident_id)
            .await
            .map_err(MetaHttpResponse::internal_error)?
        {
            continue;
        }
        let eligible = alert_incidents::get_rw(org, &other.incident_id)
            .await
            .map_err(MetaHttpResponse::internal_error)?
            .as_ref()
            .is_some_and(alert_incidents::is_similarity_eligible);
        if eligible || rca_scope::rca_caller(org, viewer, headers).await != *caller {
            return Err(forbidden());
        }
        changed.insert(other.incident_id.clone());
    }
    similar.retain(|other| !changed.contains(&other.incident_id));
    Ok(())
}

pub(super) async fn retain_eligible(
    org: &str,
    source: &str,
    security_case: bool,
    similar: &mut Vec<SimilarIncident>,
) -> Result<(), Response> {
    let ids: Vec<_> = std::iter::once(source)
        .chain(similar.iter().map(|row| row.incident_id.as_str()))
        .collect();
    let rows = alert_incidents::get_many_with(get_orm_client_rw().await, org, &ids)
        .await
        .map_err(MetaHttpResponse::internal_error)?;
    let anchor = rows
        .iter()
        .find(|row| row.id == source)
        .ok_or_else(|| MetaHttpResponse::not_found("Incident not found"))?;
    if anchor.security_case != security_case {
        return Err(MetaHttpResponse::forbidden(
            "The brief's access changed during the read",
        ));
    }
    if !alert_incidents::is_similarity_eligible(anchor) {
        similar.clear();
        return Ok(());
    }
    let eligible: HashSet<_> = rows
        .iter()
        .filter(|row| alert_incidents::is_similarity_eligible(row))
        .map(|row| row.id.as_str())
        .collect();
    similar.retain(|row| eligible.contains(row.incident_id.as_str()));
    Ok(())
}

async fn visible_links<'a>(
    org: &str,
    incident: &str,
    viewer: &str,
    caller: &RcaCaller,
    links: &'a [IncidentLink],
) -> Result<Vec<VisibleLink<'a>>, Response> {
    if links.is_empty() || !incidents_v2_enabled() || !caller.history_allowed() {
        return Ok(Vec::new());
    }
    let links = preferred_links(links);
    let ids: Vec<_> = std::iter::once(incident)
        .chain(links.keys().copied())
        .collect();
    let rows = alert_incidents::get_many_with(get_orm_client_rw().await, org, &ids)
        .await
        .map_err(MetaHttpResponse::internal_error)?;
    if !rows
        .iter()
        .any(|row| row.id == incident && alert_incidents::is_similarity_eligible(row))
    {
        return Ok(Vec::new());
    }
    let mut ranked: Vec<_> = rows
        .into_iter()
        .filter(|row| row.id != incident)
        .filter_map(|incident| {
            let (link, score) = *links.get(incident.id.as_str())?;
            Some(VisibleLink {
                incident,
                link,
                score,
            })
        })
        .collect();
    ranked.sort_unstable_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| b.incident.first_alert_at.cmp(&a.incident.first_alert_at))
            .then_with(|| b.incident.created_at.cmp(&a.incident.created_at))
            .then_with(|| b.incident.id.cmp(&a.incident.id))
    });
    let mut results = Vec::new();
    for row in ranked {
        let id = &row.incident.id;
        if security::guard_case(org, viewer, "GET", id).await.is_err()
            || !alert_incidents::is_similarity_eligible(&row.incident)
            || !rca_scope::may_read_run_history(org, caller, id).await
        {
            continue;
        }
        results.push(row);
        if results.len() == SIMILAR_INCIDENT_LIMIT {
            break;
        }
    }
    Ok(results)
}

fn preferred_links(links: &[IncidentLink]) -> HashMap<&str, (&IncidentLink, f64)> {
    let mut preferred = HashMap::new();
    for link in links {
        let Some(score) = link.score else {
            continue;
        };
        if link.kind == LinkKind::Recurrence {
            preferred.insert(link.related_incident_id.as_str(), (link, score));
        } else {
            preferred
                .entry(link.related_incident_id.as_str())
                .or_insert((link, score));
        }
    }
    preferred
}

async fn project(visible: VisibleLink<'_>) -> Result<SimilarIncident, Response> {
    let VisibleLink {
        incident: row,
        link,
        score,
    } = visible;
    let events = incident_events::get_rw(&row.org_id, &row.id)
        .await
        .map_err(MetaHttpResponse::internal_error)?;
    let cause_class = reviewed_cause(row.cause_reviewed_at, row.resolution_cause.as_deref());
    let cause_text = row
        .cause_reviewed_at
        .zip(cause_class)
        .and_then(|(at, class)| reviewed_cause_text(&events, at, class))
        .map(str::to_owned);
    let kind = if link.kind == LinkKind::Recurrence {
        SimilarIncidentKind::Recurrence
    } else {
        SimilarIncidentKind::Similar
    };
    Ok(SimilarIncident {
        title: row.title.unwrap_or_else(|| row.id.clone()),
        incident_id: row.id,
        number: row.number,
        kind,
        score,
        reasons: link.reasons.clone(),
        status: row
            .status
            .parse()
            .map_err(MetaHttpResponse::internal_error)?,
        first_alert_at: row.first_alert_at,
        resolved_at: row.resolved_at,
        cause_class,
        cause_text,
        past_fix: past_fix(&events),
    })
}

fn past_fix(events: &[IncidentEvent]) -> Option<PastFix> {
    let mut applied = HashMap::new();
    let mut superseded = HashMap::new();
    let mut current = None;
    let mut last_applied = None;
    let mut last_verified: Option<(usize, &IncidentEvent)> = None;
    for (index, event) in events.iter().enumerate() {
        match &event.event_type {
            IncidentEventType::FixApplied { attempt_id, .. } => {
                applied.insert(attempt_id.as_str(), (index, event));
                current = Some((index, event));
                last_applied = current;
            }
            IncidentEventType::FixSuperseded {
                attempt_id,
                superseded_attempt_id,
                ..
            } => {
                superseded.insert(attempt_id.as_str(), superseded_attempt_id.as_str());
                current = None;
            }
            IncidentEventType::Resolved { .. } | IncidentEventType::Reopened { .. } => {
                current = None
            }
            IncidentEventType::FixRetracted {
                attempt_id,
                revived_attempt_id,
                ..
            } => {
                let original = superseded
                    .get(attempt_id.as_str())
                    .and_then(|id| applied.get(id).copied());
                current = None;
                if let Some((revived, fix)) = revived_attempt_id.as_deref().zip(original) {
                    applied.insert(revived, fix);
                    current = Some(fix);
                }
            }
            IncidentEventType::RecoveryVerified { .. } => {
                if let Some((index, _)) = current
                    && last_verified.is_none_or(|(last, _)| index > last)
                {
                    last_verified = current;
                }
            }
            _ => {}
        }
    }
    let (_, event) = last_verified.or(last_applied)?;
    let IncidentEventType::FixApplied {
        summary,
        kind,
        option_key,
        command,
        source_ref,
        ..
    } = &event.event_type
    else {
        return None;
    };
    Some(PastFix {
        summary: summary.clone(),
        kind: kind.clone(),
        option_key: option_key.clone(),
        command: command.clone(),
        source_ref: source_ref.clone(),
        verified: last_verified.is_some(),
        at: event.timestamp,
    })
}
