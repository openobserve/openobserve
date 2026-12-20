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

//! Why a security case stands apart from its detection's one case, and what became of its
//! detection, read for a page of cases in a fixed number of batched reads.

use std::collections::{HashMap, HashSet};

use config::meta::alerts::incidents::{
    CaseOrigin, CaseOriginKind, CaseRef, DetectionGone, IncidentEvent, IncidentEventType,
    JoinedEntity, NewerCase, OlderCase,
};
use infra::table::entity::alert_incidents::Model;
use o2_enterprise::enterprise::security::cases::{self, CaseGrouping};
use serde_json::Value;

/// A security case as its reasons are read: its row and the alerts that fired into it.
pub(crate) struct CaseRow<'a> {
    pub id: &'a str,
    pub title: Option<&'a str>,
    pub group_values: &'a Value,
    pub alert_ids: Vec<&'a str>,
}

/// One case's reasons; both `None` for a detection's one case whose detection is live.
#[derive(Debug)]
pub(crate) struct Reasons {
    pub origin: Option<CaseOrigin>,
    pub detection_gone: Option<DetectionGone>,
}

/// The org's cached alerts by id, with what a security detection among them is titled and set to.
pub(crate) struct LiveAlerts(HashMap<String, Option<LiveDetection>>);

impl LiveAlerts {
    /// One pass over the alert cache, the source the case paths already read detections from.
    pub(crate) async fn of(org_id: &str) -> Self {
        let alerts = crate::db::alerts::alert::cached_alerts(org_id, |id, alert| {
            let attrs = alert.context_attributes.as_ref();
            let detection =
                config::meta::alerts::alert::is_siem_detection(attrs).then(|| LiveDetection {
                    title: super::incidents::detection_rule_title(alert),
                    grouping: cases::CaseOptions::of_attributes(attrs).grouping,
                });
            Some((id.to_string(), detection))
        });
        Self(alerts.await.into_iter().collect())
    }

    fn detections<'a>(&'a self, alert_ids: &'a [&str]) -> impl Iterator<Item = &'a LiveDetection> {
        alert_ids.iter().filter_map(|id| self.0.get(*id)?.as_ref())
    }

    /// None of `alert_ids` is an alert of the org any more.
    fn all_gone(&self, alert_ids: &[&str]) -> bool {
        !alert_ids.is_empty() && alert_ids.iter().all(|id| !self.0.contains_key(*id))
    }

    /// The alert ids of the live security detections titled `title`.
    fn titled<'a>(&'a self, title: &'a str) -> impl Iterator<Item = &'a str> {
        self.0
            .iter()
            .filter(move |(_, d)| d.as_ref().is_some_and(|d| d.title == title))
            .map(|(id, _)| id.as_str())
    }
}

/// A live security detection, as a case's reasons read it.
pub(crate) struct LiveDetection {
    title: String,
    grouping: Option<CaseGrouping>,
}

/// Each case's reasons by id: four reads for the whole page, whatever its size.
pub(crate) async fn explain(
    org_id: &str,
    rows: &[CaseRow<'_>],
    live: &LiveAlerts,
) -> Result<HashMap<String, Reasons>, anyhow::Error> {
    let mut origins = origins(org_id, rows, live).await?;
    let mut fates = fates(org_id, rows, live).await?;
    Ok(rows
        .iter()
        .map(|row| {
            let reasons = Reasons {
                origin: origins.remove(row.id),
                detection_gone: fates.remove(row.id),
            };
            (row.id.to_string(), reasons)
        })
        .collect())
}

/// The latest case of a removed detection whose `newer_case` is `case`, for its detail read.
pub(crate) async fn older_case(
    org_id: &str,
    case: &CaseRow<'_>,
    live: &LiveAlerts,
) -> Result<Option<OlderCase>, anyhow::Error> {
    let titles: HashSet<&str> = live
        .detections(&case.alert_ids)
        .map(|d| d.title.as_str())
        .collect();
    if titles.is_empty() {
        return Ok(None);
    }
    let named: Vec<String> = titles.iter().map(|t| t.to_string()).collect();
    let titled = infra::table::alert_incidents::cases_titled(org_id, &named).await?;
    let candidates: Vec<Model> = titled
        .into_iter()
        .filter(|c| c.id != case.id)
        .filter(|c| {
            let title = c.title.as_deref().unwrap_or_default();
            titles.contains(cases::case_rule_title(title, &c.group_values))
        })
        .collect();
    let ids: Vec<String> = candidates.iter().map(|c| c.id.clone()).collect();
    let alerts = alert_ids_of(&ids).await?;
    let rows: Vec<CaseRow<'_>> = candidates
        .iter()
        .map(|c| CaseRow {
            id: &c.id,
            title: c.title.as_deref(),
            group_values: &c.group_values,
            alert_ids: alerts
                .get(&c.id)
                .map_or_else(Vec::new, |a| a.iter().map(String::as_str).collect()),
        })
        .collect();
    let fates = fates(org_id, &rows, live).await?;
    Ok(candidates
        .iter()
        .filter(|c| {
            fates
                .get(&c.id)
                .and_then(|gone| gone.newer_case.as_ref())
                .is_some_and(|newer| newer.id == case.id)
        })
        .max_by_key(|c| (c.last_alert_at, c.id.as_str()))
        .map(|c| OlderCase {
            id: c.id.clone(),
            title: c.title.clone(),
            first_alert_at: c.first_alert_at,
            last_alert_at: c.last_alert_at,
            alert_count: c.alert_count,
        }))
}

/// Came back beats moved out: a second case on the same entity is told apart by its return.
async fn origins(
    org_id: &str,
    rows: &[CaseRow<'_>],
    live: &LiveAlerts,
) -> Result<HashMap<String, CaseOrigin>, anyhow::Error> {
    let ids: Vec<String> = rows.iter().map(|r| r.id.to_string()).collect();
    let client = infra::db::get_orm_client_ro().await;
    let timelines: HashMap<String, Vec<IncidentEvent>> =
        infra::table::incident_events::timelines_with(client, org_id, &ids)
            .await?
            .into_iter()
            .collect();
    let mut origins: HashMap<String, CaseOrigin> = rows
        .iter()
        .filter_map(|row| {
            let events = timelines.get(row.id).map_or(&[][..], Vec::as_slice);
            Some((row.id.to_string(), origin_of(row, events, live)?))
        })
        .collect();
    let from: Vec<String> = origins
        .values()
        .filter_map(|o| Some(o.from_case.as_ref()?.id.clone()))
        .collect();
    let titles = infra::table::alert_incidents::titles(org_id, &from).await?;
    for from_case in origins.values_mut().filter_map(|o| o.from_case.as_mut()) {
        from_case.title = titles.get(&from_case.id).cloned();
    }
    Ok(origins)
}

fn origin_of(row: &CaseRow<'_>, events: &[IncidentEvent], live: &LiveAlerts) -> Option<CaseOrigin> {
    let entity = cases::case_key_entity(row.title, row.group_values).map(|e| JoinedEntity {
        kind: e.kind().to_string(),
        value: e.value,
    });
    let from = |id: &str| {
        Some(CaseRef {
            id: id.to_string(),
            title: None,
        })
    };
    let came_back = events.iter().rev().find_map(|e| match &e.event_type {
        IncidentEventType::RecurrenceOf { incident_id } => Some(incident_id),
        _ => None,
    });
    if let Some(earlier) = came_back {
        return Some(CaseOrigin {
            kind: CaseOriginKind::CameBack,
            from_case: from(earlier),
            entity: None,
            alert_count: None,
            span_secs: None,
        });
    }
    let moved = events.iter().rev().find_map(|e| match &e.event_type {
        IncidentEventType::PromotedFrom {
            incident_id,
            evaluations,
            span_secs,
        } => Some((incident_id, *evaluations, *span_secs)),
        _ => None,
    });
    if let Some((detection_case, evaluations, span_secs)) = moved {
        return Some(CaseOrigin {
            kind: CaseOriginKind::MovedOut,
            from_case: from(detection_case),
            entity,
            alert_count: evaluations,
            span_secs,
        });
    }
    let by_setting = entity.is_some()
        && live
            .detections(&row.alert_ids)
            .any(|d| d.grouping == Some(CaseGrouping::Entity));
    by_setting.then_some(CaseOrigin {
        kind: CaseOriginKind::OwnCaseBySetting,
        from_case: None,
        entity,
        alert_count: None,
        span_secs: None,
    })
}

/// [DetectionGone] of each case whose detections are all gone: two reads find the newer cases.
async fn fates(
    org_id: &str,
    rows: &[CaseRow<'_>],
    live: &LiveAlerts,
) -> Result<HashMap<String, DetectionGone>, anyhow::Error> {
    let gone: Vec<(&CaseRow<'_>, Vec<&str>)> = rows
        .iter()
        .filter(|row| live.all_gone(&row.alert_ids))
        .map(|row| {
            let rule = cases::case_rule_title(row.title.unwrap_or_default(), row.group_values);
            (row, live.titled(rule).collect())
        })
        .collect();
    let successors: Vec<String> = gone
        .iter()
        .flat_map(|(_, live)| live.iter().map(|id| id.to_string()))
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let open = infra::table::alert_incidents::open_cases_holding(org_id, &successors).await?;
    let ids: Vec<String> = open.iter().map(|c| c.id.clone()).collect();
    let holding = alert_ids_of(&ids).await?;
    Ok(gone
        .into_iter()
        .map(|(row, successors)| {
            let fate = DetectionGone {
                replaced: !successors.is_empty(),
                newer_case: newer_case(row, &successors, &open, &holding),
            };
            (row.id.to_string(), fate)
        })
        .collect())
}

/// Where `successors` file the case's alerts now: their open case on its entity, else their
/// open detection case.
fn newer_case(
    row: &CaseRow<'_>,
    successors: &[&str],
    open: &[Model],
    holding: &HashMap<String, Vec<String>>,
) -> Option<NewerCase> {
    let held = |case: &&Model| {
        holding
            .get(&case.id)
            .is_some_and(|alerts| alerts.iter().any(|a| successors.contains(&a.as_str())))
    };
    let keyed = entity_key(row.group_values);
    let latest = |same: &dyn Fn(&Model) -> bool| {
        open.iter()
            .filter(held)
            .filter(|c| same(c))
            .max_by_key(|c| (c.last_alert_at, c.id.as_str()))
    };
    let on_entity = (!keyed.is_empty())
        .then(|| latest(&|c: &Model| entity_key(&c.group_values) == keyed))
        .flatten();
    on_entity
        .or_else(|| latest(&|c: &Model| cases::match_key(&c.group_values).is_empty()))
        .map(|c| NewerCase {
            id: c.id.clone(),
            title: c.title.clone(),
            status: c.status.parse().unwrap_or_default(),
            alert_count: c.alert_count,
        })
}

/// A case's group key without its detection: the entity it is about, empty for a detection case.
fn entity_key(group_values: &Value) -> HashMap<String, String> {
    let mut key = cases::match_key(group_values);
    key.remove(cases::DETECTION_KEY);
    key
}

/// The alerts that fired into each of `ids`, in one grouped read.
async fn alert_ids_of(ids: &[String]) -> Result<HashMap<String, Vec<String>>, anyhow::Error> {
    Ok(infra::table::alert_incidents::get_alert_counts(ids)
        .await?
        .into_iter()
        .map(|(id, counts)| {
            let alerts = counts.groups.into_iter().map(|g| g.alert_id).collect();
            (id, alerts)
        })
        .collect())
}
