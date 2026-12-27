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

//! Security case queue work: search across every page, bulk triage, handoff and merging.

use std::collections::HashMap;

use axum::{
    Json,
    extract::{Path, Query},
    response::Response,
};
use config::meta::alerts::{
    case_sla::{CaseSla, SlaState},
    incidents::{CaseVerdict, Incident, IncidentEvent, IncidentSeverity},
};
use infra::table::{
    alert_incidents::{CaseSearch, TeamFilter},
    entity::alert_incidents,
};
use o2_enterprise::enterprise::security::{
    audit, cases,
    queue::{self, QueueSettings, QueueSort},
    tuning::MAX_TRIAGE_SUPPRESSION_MINUTES,
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    auth::UserEmail,
    autoresolve::incident::{self, RESPONSE_FAILED, RESPONSE_NEEDS_APPROVAL},
};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::guard_siem_case;
use crate::common::meta::http::HttpResponse as MetaHttpResponse;

/// Most cases one search reads before text matching; older ones need a narrower filter.
const SEARCH_SCAN_CAP: u64 = 5000;
/// Most ids "select all matching" returns, and most cases one bulk action touches.
pub const MAX_BULK_CASES: usize = 1000;
pub const MAX_MERGE_SOURCES: usize = 100;
const MAX_PAGE_SIZE: usize = 500;
const UNASSIGNED: &str = "none";
/// Why a bulk close left a case open.
const HIGH_PRIORITY: &str = "high_priority";

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct CaseSearchQuery {
    /// Comma-separated: `open`, `acknowledged`, `resolved`.
    pub status: Option<String>,
    /// Comma-separated: `P1`..`P4`.
    pub priority: Option<String>,
    /// Comma-separated detection ids; cases any of them fired into.
    pub alert_id: Option<String>,
    /// Matches the case's host, user or address.
    pub entity: Option<String>,
    /// An assignee's email, `me` for the caller, or `none` for unassigned cases.
    pub assignee: Option<String>,
    /// Comma-separated team ids, `mine` for the caller's teams, or `none` for cases without one.
    pub team: Option<String>,
    /// Comma-separated: `breached`, `due_soon`, `on_track`.
    pub sla: Option<String>,
    /// `activity` (default) or `sla`, earliest due first.
    pub sort: Option<String>,
    /// Matches title, id, assignee and entities.
    pub q: Option<String>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
    /// Also return every matching id, up to the bulk cap.
    pub select_all: Option<bool>,
    /// `needs_approval`: only cases whose AutoResolve run waits for a decision.
    pub response: Option<String>,
}

/// One entity a case is about.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct CaseEntity {
    /// `host`, `user` or `ip`.
    pub kind: String,
    pub value: String,
}

/// A case as the queue lists it: the incident plus the entities it is about.
#[derive(Debug, Serialize, ToSchema)]
pub struct CaseSearchItem {
    #[serde(flatten)]
    pub incident: Incident,
    /// The case's key entity; `None` for a rolled-up case.
    pub entity: Option<String>,
    /// `host`, `user` or `ip`.
    pub entity_kind: Option<String>,
    /// Every entity the case holds, its key first.
    pub entities: Vec<CaseEntity>,
    /// Distinct detections that fired into the case.
    pub detections: usize,
    /// The case's AutoResolve response: `failed` when its newest run failed, else `needs_approval`
    /// or `running` while a run is live, else null.
    pub response: Option<&'static str>,
    /// Id of the Security team whose queue holds it.
    pub team: Option<String>,
    /// Its earliest running response target; `None` once met or without one.
    pub sla: Option<CaseSla>,
    /// When it was last handed to its current analyst, in microseconds.
    pub handed_off_at: Option<i64>,
}

/// What a case row adds to its incident for the queue.
#[derive(Debug, Default)]
struct QueueFields {
    team: Option<String>,
    sla: Option<CaseSla>,
    handed_off_at: Option<i64>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct CaseSearchResponse {
    pub incidents: Vec<CaseSearchItem>,
    pub total: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ids: Option<Vec<String>>,
    /// More cases matched than the search reads or `ids` holds.
    pub capped: bool,
    /// Detections with cases under every filter but `alert_id`, most cases first.
    pub detection_facets: Vec<DetectionFacet>,
}

/// One detection the case filter can pick, with how many matching cases it fired into.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct DetectionFacet {
    pub alert_id: String,
    pub alert_name: String,
    /// The detection's rule title; its name when the detection is gone.
    pub title: String,
    pub count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BulkAction {
    Close,
    Assign,
    Priority,
    Status,
    Team,
}

#[derive(Debug, Deserialize)]
pub struct BulkRequest {
    pub ids: Vec<String>,
    pub action: BulkAction,
    #[serde(default)]
    pub verdict: Option<CaseVerdict>,
    #[serde(default)]
    pub reason: Option<String>,
    /// Empty unassigns.
    #[serde(default)]
    pub assigned_to: Option<String>,
    /// A team id; empty takes the cases out of every team's queue.
    #[serde(default)]
    pub team: Option<String>,
    #[serde(default)]
    pub severity: Option<IncidentSeverity>,
    /// `open` or `acknowledged`; closing goes through `close`.
    #[serde(default)]
    pub status: Option<String>,
    /// Closing skips P1 and P2 cases unless this is set.
    #[serde(default)]
    pub include_high: bool,
    /// Benign close only: also suppress similar firings for this many minutes.
    #[serde(default)]
    pub suppress_minutes: Option<u32>,
}

#[derive(Debug, Serialize)]
pub struct BulkFailure {
    pub id: String,
    pub error: String,
}

/// A P1 or P2 case a close left open because the request did not include high priorities.
#[derive(Debug, Serialize)]
pub struct BulkSkip {
    pub id: String,
    pub priority: String,
    pub entity: Option<String>,
    /// `high_priority`.
    pub reason: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BulkOutcome {
    Updated,
    Failed,
    Skipped,
}

/// One case's outcome, in request order.
#[derive(Debug, Serialize)]
pub struct BulkResult {
    pub id: String,
    pub outcome: BulkOutcome,
    pub priority: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Default, Serialize)]
pub struct BulkResponse {
    pub updated: Vec<String>,
    pub failed: Vec<BulkFailure>,
    pub skipped: Vec<BulkSkip>,
    pub results: Vec<BulkResult>,
}

impl BulkResponse {
    fn record(&mut self, id: String, priority: Option<String>, outcome: Result<(), String>) {
        let (kind, error) = match outcome {
            Ok(()) => {
                self.updated.push(id.clone());
                (BulkOutcome::Updated, None)
            }
            Err(error) => {
                self.failed.push(BulkFailure {
                    id: id.clone(),
                    error: error.clone(),
                });
                (BulkOutcome::Failed, Some(error))
            }
        };
        self.results.push(BulkResult {
            id,
            outcome: kind,
            priority,
            error,
        });
    }

    fn skip(&mut self, id: String, priority: String, entity: Option<String>) {
        self.results.push(BulkResult {
            id: id.clone(),
            outcome: BulkOutcome::Skipped,
            priority: Some(priority.clone()),
            error: None,
        });
        self.skipped.push(BulkSkip {
            id,
            priority,
            entity,
            reason: HIGH_PRIORITY.to_string(),
        });
    }
}

#[derive(Debug, Deserialize)]
pub struct MergeRequest {
    pub target_id: String,
    pub source_ids: Vec<String>,
    #[serde(default)]
    pub reason: Option<String>,
}

/// A person a case can be assigned to.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct CaseAssignee {
    pub email: String,
    pub first_name: String,
    pub last_name: String,
}

/// Hands one case to another analyst or team; a move between two owners needs the note.
#[derive(Debug, Default, Deserialize)]
pub struct HandoffRequest {
    /// The new analyst; absent keeps the current one, empty unassigns.
    #[serde(default)]
    pub assigned_to: Option<String>,
    /// The new team id; absent keeps the current one, empty clears it.
    #[serde(default)]
    pub team: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
}

/// The case after a handoff, with the team the incident does not carry.
#[derive(Debug, Serialize)]
pub struct HandoffResponse {
    #[serde(flatten)]
    pub incident: Incident,
    pub team: Option<String>,
    /// Whether the previous owner's acknowledgement moved to the new analyst.
    pub ack_moved: bool,
}

/// Who a handoff gives the case to, as its note names them.
enum Owner<'a> {
    Analyst(Option<&'a str>),
    Team(Option<String>),
}

/// One bulk change, checked once before it runs on every case.
enum Change {
    Close(CaseVerdict, String),
    Assign(Option<String>),
    Priority(IncidentSeverity),
    Status(String),
    Team(Option<String>),
}

#[utoipa::path(
    get,
    path = "/{org_id}/security/cases/search",
    context_path = "/api",
    tag = "Security",
    operation_id = "SearchSecurityCases",
    summary = "Search security cases across every page",
    description = "Filters the org's security cases by status, priority, detection, entity, assignee and free text, most recent activity first. With `select_all` it also returns every matching id, up to 1000, for a bulk action.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("status" = Option<String>, Query, description = "Comma-separated: open, acknowledged, resolved"),
        ("priority" = Option<String>, Query, description = "Comma-separated: P1 to P4"),
        ("alert_id" = Option<String>, Query, description = "Comma-separated detection ids; cases any of them fired into"),
        ("entity" = Option<String>, Query, description = "Matches the case's host, user or address"),
        ("assignee" = Option<String>, Query, description = "An assignee's email, me for the caller, or none for unassigned cases"),
        ("team" = Option<String>, Query, description = "Comma-separated team ids, mine for the caller's teams, or none for cases without a team"),
        ("sla" = Option<String>, Query, description = "Comma-separated: breached, due_soon, on_track"),
        ("sort" = Option<String>, Query, description = "activity (default) or sla, earliest due time first"),
        ("q" = Option<String>, Query, description = "Matches title, id, assignee and entities"),
        ("limit" = Option<usize>, Query, description = "Cases per page, 1 to 500 (default 50)"),
        ("offset" = Option<usize>, Query, description = "Cases to skip"),
        ("select_all" = Option<bool>, Query, description = "Also return every matching id, up to 1000"),
        ("response" = Option<String>, Query, description = "needs_approval: only cases whose AutoResolve run waits for a decision"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = CaseSearchResponse),
        (status = 400, description = "Bad Request", content_type = "application/json"),
        (status = 403, description = "Needs the Security read grant", content_type = "application/json"),
    ),
    extensions(
        ("x-o2-mcp" = json!({
            "enabled": true,
            "readOnlyHint": true,
            "category": "security",
            "description": "List Security cases filtered by status, priority (P1-P4), detection, entity, assignee or text, most recent activity first; read one with GetIncident and its timeline with GetIncidentEvents"
        }))
    ),
)]
pub async fn search_cases(
    Path(org_id): Path<String>,
    Query(query): Query<CaseSearchQuery>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(resp) = guard_siem_case(&org_id, &user_email.user_id, "GET", true).await {
        return resp;
    }
    let wanted = match non_empty(query.response.as_deref()).as_deref() {
        Some(RESPONSE_NEEDS_APPROVAL) => Some(RESPONSE_NEEDS_APPROVAL),
        Some(_) => return MetaHttpResponse::bad_request("response can only be needs_approval"),
        None => None,
    };
    let states = match sla_states(query.sla.as_deref()) {
        Ok(states) => states,
        Err(msg) => return MetaHttpResponse::bad_request(msg),
    };
    let sort = match non_empty(query.sort.as_deref()).map(|s| QueueSort::parse(&s)) {
        Some(None) => return MetaHttpResponse::bad_request("sort is activity or sla"),
        Some(Some(sort)) => sort,
        None => QueueSort::Activity,
    };
    let responses = match incident::case_responses(&org_id).await {
        Ok(responses) => responses,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let (queue_settings, targets) = match db::organization::read_org_setting(&org_id, |s| {
        (s.security_queue.clone(), s.security_cases.sla_targets)
    })
    .await
    {
        Ok(read) => read,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let now = chrono::Utc::now().timestamp_micros();
    let soon = targets.due_soon_micros();
    let search = CaseSearch {
        statuses: list_param(query.status.as_deref()),
        severities: list_param(query.priority.as_deref())
            .into_iter()
            .map(|p| p.to_ascii_uppercase())
            .collect(),
        alert_ids: list_param(query.alert_id.as_deref()),
        assignee: non_empty(query.assignee.as_deref()).map(|a| {
            if a.eq_ignore_ascii_case(UNASSIGNED) {
                None
            } else if a == queue::ME {
                Some(user_email.user_id.clone())
            } else {
                Some(a)
            }
        }),
        team: team_filter(query.team.as_deref(), &queue_settings, &user_email.user_id),
        // Breached and due soon are both "due before the lead ends", one indexed range each.
        sla_due_before: (!states.is_empty() && !states.contains(&SlaState::OnTrack))
            .then_some(now + soon),
    };
    let rows = match infra::table::alert_incidents::search_security_cases(
        &org_id,
        &search,
        SEARCH_SCAN_CAP,
    )
    .await
    {
        Ok(rows) => rows,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let scan_capped = rows.len() as u64 >= SEARCH_SCAN_CAP;
    // Without a detection filter the facets count the same rows the page does.
    let matched_all: Vec<alert_incidents::Model> = if search.alert_ids.is_empty() {
        facet_candidates(rows.clone(), &states, wanted, &responses, now, soon)
    } else {
        Vec::new()
    };
    let text = non_empty(query.q.as_deref()).map(|q| q.to_lowercase());
    let entity = non_empty(query.entity.as_deref()).map(|q| q.to_lowercase());
    // Text also matches the detections that fired into a case, read only when text is asked for.
    let mut detection_names = match &text {
        Some(_) => {
            let ids: Vec<String> = rows.iter().map(|r| r.id.clone()).collect();
            match infra::table::alert_incidents::get_alert_counts(&ids).await {
                Ok(counts) => counts,
                Err(e) => return MetaHttpResponse::internal_error(e),
            }
        }
        None => Default::default(),
    };
    let matched: Vec<alert_incidents::Model> = rows
        .into_iter()
        .filter(|row| {
            let names: Vec<String> = detection_names
                .remove(&row.id)
                .map(|c| c.groups.into_iter().map(|g| g.alert_name).collect())
                .unwrap_or_default();
            case_matches(row, text.as_deref(), entity.as_deref(), &names)
                && wanted.is_none_or(|w| responses.get(&row.id) == Some(&w))
                && in_sla_state(row, &states, now, soon)
        })
        .collect();
    let matched = match sort {
        QueueSort::Activity => matched,
        QueueSort::Sla => by_due_time(matched, now, soon),
    };
    let facet_rows = if search.alert_ids.is_empty() {
        None
    } else {
        let unfiltered = CaseSearch {
            alert_ids: Vec::new(),
            ..search.clone()
        };
        match infra::table::alert_incidents::search_security_cases(
            &org_id,
            &unfiltered,
            SEARCH_SCAN_CAP,
        )
        .await
        {
            Ok(rows) => Some(facet_candidates(
                rows, &states, wanted, &responses, now, soon,
            )),
            Err(e) => return MetaHttpResponse::internal_error(e),
        }
    };
    let detection_facets = match detection_facets(
        &org_id,
        facet_rows.as_deref().unwrap_or(&matched_all),
        text.as_deref(),
        entity.as_deref(),
    )
    .await
    {
        Ok(facets) => facets,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let total = matched.len();
    let ids = query.select_all.unwrap_or_default().then(|| {
        matched
            .iter()
            .take(MAX_BULK_CASES)
            .map(|c| c.id.clone())
            .collect::<Vec<_>>()
    });
    let limit = query.limit.unwrap_or(50).clamp(1, MAX_PAGE_SIZE);
    let page: Vec<alert_incidents::Model> = matched
        .into_iter()
        .skip(query.offset.unwrap_or_default())
        .take(limit)
        .collect();
    let listed: Vec<(String, i64)> = page.iter().map(|c| (c.id.clone(), c.created_at)).collect();
    let mut queued: HashMap<String, QueueFields> = page
        .iter()
        .map(|c| {
            let fields = QueueFields {
                team: c.team.clone(),
                sla: case_sla(c, now, soon),
                handed_off_at: c.handed_off_at,
            };
            (c.id.clone(), fields)
        })
        .collect();
    let failed = match incident::failed_responses(&org_id, &listed).await {
        Ok(failed) => failed,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    match openobserve_core::alerts::incidents::incidents_with_counts(page).await {
        Ok(incidents) => MetaHttpResponse::json(CaseSearchResponse {
            incidents: incidents
                .into_iter()
                .map(|i| {
                    let response = match failed.contains(&i.id) {
                        true => Some(RESPONSE_FAILED),
                        false => responses.get(&i.id).copied(),
                    };
                    let fields = queued.remove(&i.id).unwrap_or_default();
                    search_item(i, response, fields)
                })
                .collect(),
            total,
            capped: scan_capped || (ids.is_some() && total > MAX_BULK_CASES),
            ids,
            detection_facets,
        }),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

pub async fn bulk_update(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<BulkRequest>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(resp) = guard_siem_case(&org_id, &user_id, "PUT", true).await {
        return resp;
    }
    let ids = dedup_ids(&req.ids);
    if ids.is_empty() || ids.len() > MAX_BULK_CASES {
        return MetaHttpResponse::bad_request(format!("Send between 1 and {MAX_BULK_CASES} cases"));
    }
    let change = match change_of(&req) {
        Ok(change) => change,
        Err(msg) => return MetaHttpResponse::bad_request(msg),
    };
    if let Change::Assign(Some(user)) = &change
        && !matches!(db::user::get(Some(&org_id), user).await, Ok(Some(_)))
    {
        return MetaHttpResponse::bad_request("The assignee is not a member of this org");
    }
    let suppress = match suppression_of(&req) {
        Ok(suppress) => suppress,
        Err(msg) => return MetaHttpResponse::bad_request(msg),
    };
    let teams =
        match db::organization::read_org_setting(&org_id, |s| s.security_queue.clone()).await {
            Ok(settings) => settings,
            Err(e) => return MetaHttpResponse::internal_error(e),
        };
    if let Change::Team(Some(team)) = &change
        && teams.team(team).is_none()
    {
        return MetaHttpResponse::bad_request(format!("No Security team has the id {team:?}"));
    }
    let note = match non_empty(req.reason.as_deref()) {
        Some(note) if matches!(change, Change::Assign(_) | Change::Team(_)) => {
            match queue::handoff_note(Some(&note)) {
                Ok(note) => Some(note),
                Err(msg) => return MetaHttpResponse::bad_request(msg),
            }
        }
        _ => None,
    };
    audit::mark();
    let mut out = BulkResponse::default();
    for id in ids {
        let case = match infra::table::alert_incidents::get(&org_id, &id).await {
            Ok(Some(case)) => case,
            Ok(None) => {
                out.record(id, None, Err("Case not found".to_string()));
                continue;
            }
            Err(e) => {
                out.record(id, None, Err(e.to_string()));
                continue;
            }
        };
        let priority = Some(case.severity.clone());
        if held_back(&change, &case, req.include_high) {
            let entity = cases::case_entities(&case.group_values)
                .into_iter()
                .next()
                .map(|(_, value)| value);
            out.skip(id, case.severity, entity);
            continue;
        }
        let handoff = hands_off_by(&change, &case);
        if handoff && note.is_none() {
            out.record(id, priority, Err(queue::handoff_note(None).unwrap_err()));
            continue;
        }
        let before = case.clone();
        let note = bulk_handoff_note(&change, &before, note.as_deref());
        let mut outcome = apply_change(&org_id, case, &change, &user_id).await;
        if outcome.is_ok()
            && let Some(note) = note
        {
            let to = match &change {
                Change::Assign(user) => Owner::Analyst(user.as_deref()),
                _ => Owner::Team(team_of(&change).map(|t| team_name(&teams, t))),
            };
            outcome = finish_handoff(&org_id, &before, to, note, &user_id)
                .await
                .map(|_| ());
        }
        let outcome = match (&outcome, &change, suppress) {
            (Ok(()), Change::Close(_, reason), Some(minutes))
                if suppresses(case_suppressed(&org_id, &id).await) =>
            {
                suppress_similar(&org_id, &id, minutes, reason, &user_id).await
            }
            _ => outcome,
        };
        out.record(id, priority, outcome);
    }
    MetaHttpResponse::json(out)
}

pub async fn merge_cases(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<MergeRequest>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(resp) = guard_siem_case(&org_id, &user_id, "PUT", true).await {
        return resp;
    }
    let target_id = req.target_id.trim().to_string();
    let sources: Vec<String> = dedup_ids(&req.source_ids)
        .into_iter()
        .filter(|id| *id != target_id)
        .collect();
    if target_id.is_empty() || sources.is_empty() || sources.len() > MAX_MERGE_SOURCES {
        return MetaHttpResponse::bad_request(format!(
            "Name a target and between 1 and {MAX_MERGE_SOURCES} other cases"
        ));
    }
    let reason = req.reason.as_deref().map(str::trim).unwrap_or_default();
    if reason.chars().count() > cases::MAX_VERDICT_REASON_CHARS {
        return MetaHttpResponse::bad_request(format!(
            "The reason must be {} characters or fewer",
            cases::MAX_VERDICT_REASON_CHARS
        ));
    }
    let (mut severity, muted) = match security_case(&org_id, &target_id).await {
        Ok(case) if case.status == "resolved" => {
            return MetaHttpResponse::bad_request("Reopen the target case before merging into it");
        }
        Ok(case) => (
            case.severity.parse::<IncidentSeverity>().ok(),
            case.muted_by_downtime_id.is_some(),
        ),
        Err(resp) => return resp,
    };
    let before = severity;
    let mut cases_in = Vec::with_capacity(sources.len());
    for id in &sources {
        match security_case(&org_id, id).await {
            Ok(case) => {
                severity = cases::most_severe(severity, case.severity.parse().ok());
                cases_in.push(case);
            }
            Err(resp) => return resp,
        }
    }
    let target_severity = severity.map(|s| s.to_string());
    audit::mark();
    // Firings, entities, closes and the severity raise commit together; the timeline and acks
    // follow.
    let mut unlisted = 0;
    let merged = match infra::table::alert_incidents::merge_cases_absorbing(
        &org_id,
        &target_id,
        &sources,
        target_severity.as_deref(),
        |into, from| unlisted += cases::absorb_entities(into, from).dropped,
    )
    .await
    {
        Ok(merged) => merged,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let why = if reason.is_empty() {
        format!("Merged into {target_id}")
    } else {
        format!("Merged into {target_id}: {reason}")
    };
    for id in &merged.closed {
        if let Err(e) = openobserve_core::incidents::append_event(
            &org_id,
            id,
            IncidentEvent::resolved(Some(user_id.clone())),
        )
        .await
        {
            log::error!("[SECURITY] could not record the close of merged case {org_id}/{id}: {e}");
        }
        let at = Some(merged.resolved_at);
        if let Err(e) =
            close_resolution(&org_id, id, at, CaseVerdict::Duplicate, &why, &user_id).await
        {
            log::error!("[SECURITY] could not finish closing merged case {org_id}/{id}: {e}");
        }
    }
    if let (Some(from), Some(to)) = (before, severity) {
        openobserve_core::alerts::incidents::announce_severity_change(
            &org_id, &target_id, from, to, &user_id, muted,
        )
        .await;
    }
    openobserve_core::alerts::incidents::retitle_merged_case(&org_id, &target_id).await;
    if let Err(e) = openobserve_core::incidents::append_event(
        &org_id,
        &target_id,
        IncidentEvent::comment(&user_id, merge_note(&cases_in, reason, unlisted)),
    )
    .await
    {
        log::error!("[SECURITY] could not record the merge on {org_id}/{target_id}: {e}");
    }
    match openobserve_core::alerts::incidents::get_incident_with_alerts(
        &org_id, &target_id, &user_id,
    )
    .await
    {
        Ok(Some(case)) => MetaHttpResponse::json(case.incident),
        Ok(None) => MetaHttpResponse::not_found("Incident not found"),
        Err(e) => match openobserve_core::authz::unavailable::list_unavailable(&e) {
            Some(outage) => openobserve_core::authz::unavailable::unavailable_response(
                openobserve_core::authz::unavailable::SITE_PERMISSION_CHECK,
                outage,
            ),
            None => MetaHttpResponse::internal_error(e),
        },
    }
}

/// The org's people a case can be assigned to, for those who may triage Security cases; the
/// users API shows a Security role only the caller.
pub async fn list_assignees(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(resp) = guard_siem_case(&org_id, &user_email.user_id, "PUT", true).await {
        return resp;
    }
    let prefix = format!("{org_id}/");
    let emails: Vec<String> = common::infra::config::ORG_USERS
        .iter()
        .filter(|u| u.key().starts_with(&prefix))
        .map(|u| u.value().email.clone())
        .collect();
    let mut users = Vec::with_capacity(emails.len());
    for email in emails {
        if let Some(user) = openobserve_core::users::get_user(Some(&org_id), &email).await {
            users.push(user);
        }
    }
    MetaHttpResponse::json(assignees(users))
}

/// Hands a case to another analyst or team, noting why and moving the old analyst's ack.
pub async fn hand_off_case(
    Path((org_id, case_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<HandoffRequest>,
) -> Response {
    let user_id = user_email.user_id;
    if let Err(resp) = guard_siem_case(&org_id, &user_id, "PUT", true).await {
        return resp;
    }
    let case = match security_case_read(&org_id, &case_id, true).await {
        Ok(case) if case.status == "resolved" => {
            return MetaHttpResponse::bad_request("Reopen the case before handing it off");
        }
        Ok(case) => case,
        Err(resp) => return resp,
    };
    let assignee = req.assigned_to.as_deref().map(|a| non_empty(Some(a)));
    let team = req.team.as_deref().map(|t| non_empty(Some(t)));
    if assignee.is_none() && team.is_none() {
        return MetaHttpResponse::bad_request("Name the analyst or team to hand the case to");
    }
    if let Some(Some(user)) = &assignee
        && !matches!(db::user::get(Some(&org_id), user).await, Ok(Some(_)))
    {
        return MetaHttpResponse::bad_request("The assignee is not a member of this org");
    }
    let teams =
        match db::organization::read_org_setting(&org_id, |s| s.security_queue.clone()).await {
            Ok(settings) => settings,
            Err(e) => return MetaHttpResponse::internal_error(e),
        };
    if let Some(Some(id)) = &team
        && teams.team(id).is_none()
    {
        return MetaHttpResponse::bad_request(format!("No Security team has the id {id:?}"));
    }
    let handoff = assignee
        .as_ref()
        .is_some_and(|a| queue::hands_off(case.assigned_to.as_deref(), a.as_deref()))
        || team
            .as_ref()
            .is_some_and(|t| queue::hands_off(case.team.as_deref(), t.as_deref()));
    let note = match (non_empty(req.note.as_deref()), handoff) {
        (None, false) => None,
        (note, _) => match queue::handoff_note(note.as_deref()) {
            Ok(note) => Some(note),
            Err(msg) => return MetaHttpResponse::bad_request(msg),
        },
    };
    audit::mark();
    let (org, id, by) = (org_id.as_str(), case_id.as_str(), user_id.as_str());
    let set_team = team
        .as_ref()
        .filter(|t| **t != case.team)
        .map(|t| async move {
            infra::table::alert_incidents::update_team(org, id, t.as_deref())
                .await
                .map(|_| ())
                .map_err(|e| e.to_string())
        });
    let set_analyst = assignee.as_ref().map(|user| async move {
        openobserve_core::alerts::incidents::update_assignee(org, id, user.as_deref(), by)
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
    });
    // Conditional, so a team another request set since our write is never overwritten.
    let restore = async {
        let wrote = team.clone().flatten();
        infra::table::alert_incidents::restore_team(org, id, wrote.as_deref(), case.team.as_deref())
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
    };
    if let Err(e) = write_owners(set_team, set_analyst, restore).await {
        return MetaHttpResponse::internal_error(e);
    }
    let mut ack_moved = false;
    if let Some(note) = &note {
        let to = match (&assignee, &team) {
            (Some(user), _) => Owner::Analyst(user.as_deref()),
            (None, team) => Owner::Team(team.clone().flatten().map(|t| team_name(&teams, &t))),
        };
        ack_moved = match finish_handoff(&org_id, &case, to, note, &user_id).await {
            Ok(moved) => moved,
            Err(e) => return MetaHttpResponse::internal_error(e),
        };
    }
    let updated = match infra::table::alert_incidents::get_rw(&org_id, &case_id).await {
        Ok(Some(updated)) => updated,
        Ok(None) => return MetaHttpResponse::not_found("Incident not found"),
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let team = updated.team.clone();
    match openobserve_core::alerts::incidents::incidents_with_counts(vec![updated]).await {
        Ok(mut incidents) if !incidents.is_empty() => MetaHttpResponse::json(HandoffResponse {
            incident: incidents.remove(0),
            team,
            ack_moved,
        }),
        Ok(_) => MetaHttpResponse::not_found("Incident not found"),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// Closes a security case with a verdict on its timeline, ending any acknowledgement.
pub async fn close_case(
    org_id: &str,
    id: &str,
    verdict: CaseVerdict,
    reason: &str,
    user_id: &str,
) -> Result<(), String> {
    close_resolution(org_id, id, None, verdict, reason, user_id).await
}

/// [`close_case`] for the close that set `resolved_at` when given, else for the close it makes;
/// a close since reopened or replaced records nothing and keeps the newer acknowledgement.
async fn close_resolution(
    org_id: &str,
    id: &str,
    resolved_at: Option<i64>,
    verdict: CaseVerdict,
    reason: &str,
    user_id: &str,
) -> Result<(), String> {
    use openobserve_core::alerts::{ack, incidents};

    const STALE: &str = "The case was reopened or closed again before its verdict was recorded";
    incidents::authorize_status(org_id, id, "resolved", user_id)
        .await
        .map_err(|e| format!("{e:?}"))?;
    // Finishing an earlier close is checked under the status turn and never closes again.
    let closed = match resolved_at {
        Some(at) => incidents::finish_resolution(org_id, id, user_id, at)
            .await
            .map_err(|e| e.to_string())?
            .ok_or_else(|| STALE.to_string())?,
        None => incidents::update_status(org_id, id, "resolved", user_id)
            .await
            .map_err(|e| e.to_string())?,
    };
    let recorded = match resolved_at.or(closed.resolved_at) {
        Some(at) => {
            infra::table::alert_incidents::record_verdict(org_id, id, at, user_id, verdict, reason)
                .await
        }
        None => Ok(false),
    };
    match recorded {
        Ok(true) => {}
        Ok(false) => return Err(STALE.to_string()),
        // A retry re-closes it under the same resolution time, which then records the verdict.
        Err(e) => {
            log::error!("[SECURITY] could not record the verdict of {org_id}/{id}: {e}");
            return Err(format!(
                "The case closed but its verdict was not recorded: {e}"
            ));
        }
    }
    let problem = ack::Problem::Incident {
        org_id: org_id.to_string(),
        incident_id: id.to_string(),
    };
    ack::resolve(
        &problem,
        user_id,
        config::meta::alerts::ack::AckSource::Incident,
        None,
    )
    .await
    .map(|_| ())
    .map_err(|e| format!("{e:?}"))
}

/// The org's security case `id`, or the response refusing it.
async fn security_case(org_id: &str, id: &str) -> Result<alert_incidents::Model, Response> {
    security_case_read(org_id, id, false).await
}

/// A handoff reads the primary, so the note rule and a team restore see the current owners.
async fn security_case_read(
    org_id: &str,
    id: &str,
    primary: bool,
) -> Result<alert_incidents::Model, Response> {
    let read = if primary {
        infra::table::alert_incidents::get_rw(org_id, id).await
    } else {
        infra::table::alert_incidents::get(org_id, id).await
    };
    match read {
        Ok(Some(case)) if case.security_case || super::incident_touches_siem(org_id, id).await => {
            Ok(case)
        }
        Ok(Some(_)) => Err(MetaHttpResponse::bad_request(format!(
            "{id} is not a Security case"
        ))),
        Ok(None) => Err(MetaHttpResponse::not_found(format!("Case {id} not found"))),
        Err(e) => Err(MetaHttpResponse::internal_error(e)),
    }
}

async fn apply_change(
    org_id: &str,
    case: alert_incidents::Model,
    change: &Change,
    user_id: &str,
) -> Result<(), String> {
    use openobserve_core::alerts::incidents;

    let id = case.id.as_str();
    if !case.security_case && !super::incident_touches_siem(org_id, id).await {
        return Err("Not a Security case".to_string());
    }
    match change {
        Change::Close(..) if case.status == "resolved" && case.verdict.is_some() => Ok(()),
        Change::Close(verdict, reason) => close_case(org_id, id, *verdict, reason, user_id).await,
        Change::Assign(user) => incidents::update_assignee(org_id, id, user.as_deref(), user_id)
            .await
            .map(|_| ())
            .map_err(|e| e.to_string()),
        Change::Priority(severity) => {
            incidents::update_severity(org_id, id, &severity.to_string(), user_id)
                .await
                .map(|_| ())
                .map_err(|e| e.to_string())
        }
        Change::Status(status) => {
            incidents::authorize_status(org_id, id, status, user_id)
                .await
                .map_err(|e| format!("{e:?}"))?;
            incidents::update_status(org_id, id, status, user_id)
                .await
                .map(|_| ())
                .map_err(|e| e.to_string())
        }
        Change::Team(team) if case.team == *team => Ok(()),
        Change::Team(team) => {
            infra::table::alert_incidents::update_team(org_id, id, team.as_deref())
                .await
                .map(|_| ())
                .map_err(|e| e.to_string())
        }
    }
}

/// Writes the team, then the analyst; a failed analyst write puts the old team back if unchanged.
async fn write_owners<T, A, R>(
    team: Option<T>,
    analyst: Option<A>,
    restore: R,
) -> Result<(), String>
where
    T: std::future::Future<Output = Result<(), String>>,
    A: std::future::Future<Output = Result<(), String>>,
    R: std::future::Future<Output = Result<(), String>>,
{
    let team_moved = match team {
        Some(write) => {
            write.await?;
            true
        }
        None => false,
    };
    let Some(write) = analyst else {
        return Ok(());
    };
    let Err(e) = write.await else {
        return Ok(());
    };
    if team_moved && let Err(undo) = restore.await {
        return Err(format!("{e}; the team could not be put back: {undo}"));
    }
    Err(e)
}

/// Records the required handoff note, then moves the old analyst's ack; true when it moved.
async fn finish_handoff(
    org_id: &str,
    case: &alert_incidents::Model,
    to: Owner<'_>,
    note: &str,
    user_id: &str,
) -> Result<bool, String> {
    use openobserve_core::alerts::ack;

    let (who, analyst) = match to {
        Owner::Analyst(Some(user)) => (user.to_string(), Some(user)),
        Owner::Analyst(None) => ("nobody".to_string(), None),
        Owner::Team(Some(name)) => (format!("team {name}"), None),
        Owner::Team(None) => ("no team".to_string(), None),
    };
    if let Err(e) = openobserve_core::incidents::append_event(
        org_id,
        &case.id,
        IncidentEvent::comment(user_id, format!("Handed off to {who}: {note}")),
    )
    .await
    {
        log::error!(
            "[SECURITY] could not record the handoff of {org_id}/{}: {e}",
            case.id
        );
        return Err(format!(
            "The case was handed to {who}, but its note was not saved; add it as a comment: {e}"
        ));
    }
    let (Some(new), Some(holder)) = (analyst, case.acknowledged_by.as_deref()) else {
        return Ok(false);
    };
    if case.status != "acknowledged" || holder.eq_ignore_ascii_case(new) {
        return Ok(false);
    }
    let problem = ack::Problem::Incident {
        org_id: org_id.to_string(),
        incident_id: case.id.clone(),
    };
    let source = config::meta::alerts::ack::AckSource::Incident;
    if ack::take_over(&problem, new, source).await.is_ok() {
        return Ok(true);
    }
    // A case with nothing firing has no pages to move; its row's ack still changes hands.
    let moved = match infra::table::alert_incidents::take_over_acknowledgement(
        org_id, &case.id, holder, new,
    )
    .await
    {
        Ok(true) => {
            if let Err(e) = openobserve_core::incidents::append_event(
                org_id,
                &case.id,
                IncidentEvent::acknowledged(new),
            )
            .await
            {
                log::error!(
                    "[SECURITY] could not record the ack of {org_id}/{}: {e}",
                    case.id
                );
            }
            true
        }
        Ok(false) => false,
        Err(e) => {
            log::error!(
                "[SECURITY] could not move the ack of {org_id}/{}: {e}",
                case.id
            );
            false
        }
    };
    Ok(moved)
}

/// Whether a bulk change moves this case from one analyst or team to another.
fn hands_off_by(change: &Change, case: &alert_incidents::Model) -> bool {
    match change {
        Change::Assign(user) => queue::hands_off(case.assigned_to.as_deref(), user.as_deref()),
        Change::Team(team) => queue::hands_off(case.team.as_deref(), team.as_deref()),
        _ => false,
    }
}

/// A bulk note belongs only to the cases it hands off, so an unchanged owner keeps its ack.
fn bulk_handoff_note<'a>(
    change: &Change,
    case: &alert_incidents::Model,
    note: Option<&'a str>,
) -> Option<&'a str> {
    note.filter(|_| hands_off_by(change, case))
}

fn team_of(change: &Change) -> Option<&str> {
    match change {
        Change::Team(team) => team.as_deref(),
        _ => None,
    }
}

/// A team's name for a note; its id when the team is gone.
fn team_name(teams: &QueueSettings, id: &str) -> String {
    teams
        .team(id)
        .map_or_else(|| id.to_string(), |t| t.name.clone())
}

/// Whether an unexpired suppression came from closing case `id` already; unknown when unreadable.
async fn case_suppressed(org_id: &str, id: &str) -> Option<bool> {
    let tuning = db::organization::read_org_setting(org_id, |s| s.security_tuning.shared())
        .await
        .inspect_err(|e| log::warn!("[SECURITY] tuning of {org_id} unreadable: {e}"))
        .ok()?;
    let now = chrono::Utc::now().timestamp_micros();
    Some(
        tuning
            .suppressions
            .iter()
            .any(|s| s.case_id.as_deref() == Some(id) && s.until > now),
    )
}

/// Suppresses firings like the closed case's; the case is closed either way.
async fn suppress_similar(
    org_id: &str,
    id: &str,
    minutes: u32,
    reason: &str,
    user_id: &str,
) -> Result<(), String> {
    let req = super::tuning::NewSuppression {
        alert_id: None,
        entity_kind: None,
        entity_value: None,
        case_id: Some(id.to_string()),
        duration_minutes: minutes,
        reason: reason.to_string(),
        close_case: false,
    };
    super::tuning::store_suppressions(org_id, &req, user_id)
        .await
        .map(|_| ())
        .map_err(|_| "Closed, but similar firings could not be suppressed".to_string())
}

/// A requested suppression is stored by whichever close completes, a retry included, once per
/// case; an unreadable tuning stores it, as a second identical suppression is harmless.
fn suppresses(already: Option<bool>) -> bool {
    already != Some(true)
}

/// People only, once each and by email: service accounts never own a case.
fn assignees(users: Vec<config::meta::user::User>) -> Vec<CaseAssignee> {
    let mut out: Vec<CaseAssignee> = users
        .into_iter()
        .filter(|u| !u.role.is_service_account())
        .filter(|u| !openobserve_core::organization::is_system_service_account(&u.email))
        .map(|u| CaseAssignee {
            email: u.email,
            first_name: u.first_name,
            last_name: u.last_name,
        })
        .collect();
    out.sort_by(|a, b| a.email.cmp(&b.email));
    out.dedup_by(|a, b| a.email == b.email);
    out
}

/// The kept case's timeline note: merged cases by title and id, unlisted entities, then the reason.
fn merge_note(merged: &[alert_incidents::Model], reason: &str, unlisted: usize) -> String {
    let named: Vec<String> = merged
        .iter()
        .map(|c| match c.title.as_deref().map(str::trim) {
            Some(title) if !title.is_empty() => format!("\"{title}\" ({})", c.id),
            _ => c.id.clone(),
        })
        .collect();
    let mut note = format!("Merged cases {} into this case", named.join(", "));
    if unlisted > 0 {
        note.push_str(&format!(
            ". {unlisted} of their entities are not listed here: a case lists at most {}",
            cases::MAX_LISTED_ENTITIES
        ));
    }
    if reason.is_empty() {
        note
    } else {
        format!("{note}. Reason: {reason}")
    }
}

/// Whether a close leaves this case open: P1 and P2 close only when the request says so.
fn held_back(change: &Change, case: &alert_incidents::Model, include_high: bool) -> bool {
    matches!(change, Change::Close(..))
        && !include_high
        && case.status != "resolved"
        && matches!(case.severity.as_str(), "P1" | "P2")
}

/// The suppression a benign bulk close asks for, or why it is refused.
fn suppression_of(req: &BulkRequest) -> Result<Option<u32>, String> {
    let Some(minutes) = req.suppress_minutes else {
        return Ok(None);
    };
    if req.action != BulkAction::Close || req.verdict != Some(CaseVerdict::Benign) {
        return Err("Only a benign close can suppress similar firings".to_string());
    }
    if !(1..=MAX_TRIAGE_SUPPRESSION_MINUTES).contains(&minutes) {
        return Err(format!(
            "Suppress for 1 to {MAX_TRIAGE_SUPPRESSION_MINUTES} minutes"
        ));
    }
    Ok(Some(minutes))
}

/// Each detection's matching cases among `rows`, titled from the detection, most cases first.
async fn detection_facets(
    org_id: &str,
    rows: &[alert_incidents::Model],
    text: Option<&str>,
    entity: Option<&str>,
) -> Result<Vec<DetectionFacet>, infra::errors::Error> {
    let ids: Vec<String> = rows.iter().map(|r| r.id.clone()).collect();
    let mut counts = infra::table::alert_incidents::get_alert_counts(&ids).await?;
    let groups: Vec<(
        &alert_incidents::Model,
        Vec<config::meta::alerts::incidents::IncidentAlertGroup>,
    )> = rows
        .iter()
        .map(|row| {
            let groups = counts.remove(&row.id).map(|c| c.groups).unwrap_or_default();
            (row, groups)
        })
        .collect();
    let mut facets = count_facets(&groups, text, entity);
    for facet in &mut facets {
        if let Some((_, alert)) =
            db::alerts::alert::get_alert_from_cache(org_id, &facet.alert_id).await
            && let Some(title) = alert
                .context_attributes
                .as_ref()
                .and_then(|a| a.get("sigma_title"))
                .filter(|t| !t.trim().is_empty())
        {
            facet.title = title.clone();
        }
    }
    Ok(facets)
}

/// The detection counts over cases that pass the text and entity filters.
fn count_facets(
    rows: &[(
        &alert_incidents::Model,
        Vec<config::meta::alerts::incidents::IncidentAlertGroup>,
    )],
    text: Option<&str>,
    entity: Option<&str>,
) -> Vec<DetectionFacet> {
    let mut facets: Vec<DetectionFacet> = Vec::new();
    for (row, groups) in rows {
        let names: Vec<String> = groups.iter().map(|g| g.alert_name.clone()).collect();
        if !case_matches(row, text, entity, &names) {
            continue;
        }
        for group in groups {
            match facets.iter_mut().find(|f| f.alert_id == group.alert_id) {
                Some(facet) => facet.count += 1,
                None => facets.push(DetectionFacet {
                    alert_id: group.alert_id.clone(),
                    alert_name: group.alert_name.clone(),
                    title: group.alert_name.clone(),
                    count: 1,
                }),
            }
        }
    }
    facets.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.title.cmp(&b.title)));
    facets
}

/// A listed case with its entities, detection count and queue fields.
fn search_item(
    incident: Incident,
    response: Option<&'static str>,
    fields: QueueFields,
) -> CaseSearchItem {
    let entities: Vec<CaseEntity> = cases::case_entities(&incident.group_values)
        .into_iter()
        .map(|(kind, value)| CaseEntity {
            kind: kind.to_string(),
            value,
        })
        .collect();
    let keyed = cases::match_key(&incident.group_values);
    let key = [cases::HOST_KEY, cases::USER_KEY, cases::IP_KEY]
        .into_iter()
        .find_map(|key| Some((cases::kind_of_key(key)?, keyed.get(key)?.clone())));
    let detections = incident.alert_groups.as_ref().map_or(0, Vec::len);
    CaseSearchItem {
        entity: key.as_ref().map(|(_, value)| value.clone()),
        entity_kind: key.map(|(kind, _)| kind.to_string()),
        entities,
        detections,
        incident,
        response,
        team: fields.team,
        sla: fields.sla,
        handed_off_at: fields.handed_off_at,
    }
}

/// The SLA state of a case's running clocks at `now`.
fn case_sla(case: &alert_incidents::Model, now: i64, soon: i64) -> Option<CaseSla> {
    let (ack, resolve) = infra::table::alert_incidents::running_clocks(case);
    CaseSla::of(ack, resolve, now, soon)
}

/// Whether a case's running clock is in an asked SLA state; no states keeps every case.
fn in_sla_state(case: &alert_incidents::Model, states: &[SlaState], now: i64, soon: i64) -> bool {
    states.is_empty() || case_sla(case, now, soon).is_some_and(|sla| states.contains(&sla.state))
}

/// The facet candidates the list's SLA filter keeps, so facets count what the list shows.
/// The cases detection facets count: every list filter but text, entity and the detection.
fn facet_candidates(
    cases: Vec<alert_incidents::Model>,
    states: &[SlaState],
    response: Option<&str>,
    responses: &HashMap<String, &'static str>,
    now: i64,
    soon: i64,
) -> Vec<alert_incidents::Model> {
    cases
        .into_iter()
        .filter(|c| {
            in_sla_state(c, states, now, soon)
                && response.is_none_or(|w| responses.get(&c.id) == Some(&w))
        })
        .collect()
}

/// Earliest running due time first, cases without a clock last; ties keep latest activity first.
fn by_due_time(
    mut cases: Vec<alert_incidents::Model>,
    now: i64,
    soon: i64,
) -> Vec<alert_incidents::Model> {
    cases.sort_by_key(|c| case_sla(c, now, soon).map_or(i64::MAX, |sla| sla.due_at));
    cases
}

/// The SLA states a search asks for, or why one is refused.
fn sla_states(raw: Option<&str>) -> Result<Vec<SlaState>, String> {
    list_param(raw)
        .iter()
        .map(|s| {
            SlaState::parse(s)
                .ok_or_else(|| format!("sla is breached, due_soon or on_track, not {s:?}"))
        })
        .collect()
}

/// The teams a search keeps: ids as given, `mine` for the caller's, `none` for no team.
fn team_filter(raw: Option<&str>, settings: &QueueSettings, user: &str) -> Option<TeamFilter> {
    let wanted = list_param(raw);
    if wanted.is_empty() {
        return None;
    }
    let mut filter = TeamFilter::default();
    for team in wanted {
        match team.as_str() {
            queue::NONE => filter.unteamed = true,
            queue::MINE => filter.ids.extend(settings.teams_of(user)),
            _ => filter.ids.push(team),
        }
    }
    Some(filter)
}

/// The change a bulk request asks for, or why it is refused.
fn change_of(req: &BulkRequest) -> Result<Change, String> {
    match req.action {
        BulkAction::Close => {
            match cases::closing_verdict(true, true, req.verdict, req.reason.as_deref())? {
                Some((verdict, reason)) => Ok(Change::Close(verdict, reason)),
                None => Err("Closing a Security case needs a verdict and a reason".to_string()),
            }
        }
        BulkAction::Assign => Ok(Change::Assign(non_empty(req.assigned_to.as_deref()))),
        BulkAction::Priority => req
            .severity
            .map(Change::Priority)
            .ok_or_else(|| "Name the priority".to_string()),
        BulkAction::Status => match req.status.as_deref().map(str::trim) {
            Some(s @ ("open" | "acknowledged")) => Ok(Change::Status(s.to_string())),
            _ => Err("Status is open or acknowledged; close cases with a verdict".to_string()),
        },
        BulkAction::Team => Ok(Change::Team(non_empty(req.team.as_deref()))),
    }
}

/// Whether a case's title, id, assignee, entities or detections hold `text`, and its entities
/// hold `entity`.
fn case_matches(
    case: &alert_incidents::Model,
    text: Option<&str>,
    entity: Option<&str>,
    detections: &[String],
) -> bool {
    let entities: Vec<String> = cases::case_entities(&case.group_values)
        .into_iter()
        .map(|(_, value)| value.to_lowercase())
        .collect();
    let holds = |needle: &str| entities.iter().any(|e| e.contains(needle));
    let text_ok = text.is_none_or(|t| {
        case.title
            .as_deref()
            .unwrap_or_default()
            .to_lowercase()
            .contains(t)
            || case.id.to_lowercase().contains(t)
            || case
                .assigned_to
                .as_deref()
                .unwrap_or_default()
                .to_lowercase()
                .contains(t)
            || holds(t)
            || detections
                .iter()
                .any(|name| name.replace('_', " ").to_lowercase().contains(t))
    });
    text_ok && entity.is_none_or(holds)
}

fn list_param(raw: Option<&str>) -> Vec<String> {
    raw.unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .collect()
}

fn non_empty(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

fn dedup_ids(ids: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for id in ids.iter().map(|i| i.trim()).filter(|i| !i.is_empty()) {
        if !out.iter().any(|seen| seen == id) {
            out.push(id.to_string());
        }
    }
    out
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    #[test]
    fn a_retried_close_stores_its_suppression_once() {
        assert!(
            suppresses(Some(false)),
            "the retry that completes the close"
        );
        assert!(
            !suppresses(Some(true)),
            "never a second one for the same case"
        );
        assert!(suppresses(None));
    }

    #[test]
    fn the_case_search_tool_keeps_ids_capped_and_facets() {
        let operation = <__path_search_cases as utoipa::Path>::operation();
        let mcp = &operation.extensions.as_ref().unwrap()["x-o2-mcp"];
        // summary_fields rewrites every MCP answer to {total, items}, dropping select_all's ids.
        assert!(mcp.get("summary_fields").is_none(), "{mcp}");
    }

    fn case(
        title: &str,
        dims: serde_json::Value,
        assignee: Option<&str>,
    ) -> alert_incidents::Model {
        alert_incidents::Model {
            id: "2abc".to_string(),
            org_id: "acme".to_string(),
            status: "open".to_string(),
            severity: "P3".to_string(),
            group_values: dims,
            key_type: "Primary".to_string(),
            topology_context: None,
            first_alert_at: 1,
            last_alert_at: 1,
            resolved_at: None,
            alert_count: 1,
            title: Some(title.to_string()),
            assigned_to: assignee.map(str::to_string),
            acknowledged_by: None,
            acknowledged_at: None,
            created_at: 1,
            updated_at: 1,
            muted_by_downtime_id: None,
            rca_run_id: None,
            rca_state: None,
            rca_started_at: None,
            rca_updated_at: None,
            rca_outcome: None,
            rca_confidence: None,
            rca_summary: None,
            rca_off_reason: None,
            security_case: true,
            historical: false,
            last_detection_at: None,
            verdict: None,
            resolved_by: None,
            triaged_at: None,
            sla_ack_due_at: None,
            sla_resolve_due_at: None,
            sla_started_at: None,
            team: None,
            handed_off_at: None,
        }
    }

    #[test]
    fn test_assignees_are_the_orgs_people_once_each() {
        use config::meta::user::{User, UserRole};
        let user = |email: &str, role: UserRole| User {
            email: email.to_string(),
            first_name: "First".to_string(),
            last_name: String::new(),
            password: "secret".to_string(),
            salt: String::new(),
            token: "token".to_string(),
            rum_token: None,
            role,
            org: "default".to_string(),
            is_external: false,
            password_ext: None,
        };
        let got = assignees(vec![
            user("soc.analyst@example.com", UserRole::User),
            user("bot@example.com", UserRole::ServiceAccount),
            user("incident.responder@example.com", UserRole::User),
            user("security.admin@example.com", UserRole::Admin),
            user("soc.analyst@example.com", UserRole::User),
        ]);
        let emails: Vec<&str> = got.iter().map(|a| a.email.as_str()).collect();
        assert_eq!(
            emails,
            [
                "incident.responder@example.com",
                "security.admin@example.com",
                "soc.analyst@example.com"
            ]
        );
        assert_eq!(got[0].first_name, "First");
        let wire = serde_json::to_value(&got[0]).unwrap();
        assert_eq!(
            wire.as_object().unwrap().keys().collect::<Vec<_>>(),
            ["email", "first_name", "last_name"],
            "no role, token or password leaves the endpoint"
        );
    }

    #[test]
    fn test_a_merge_note_names_the_merged_cases_and_the_reason() {
        let helpdesk = alert_incidents::Model {
            id: "3Nb5g1".to_string(),
            ..case("helpdesk$ added to admins", serde_json::json!({}), None)
        };
        let untitled = alert_incidents::Model {
            id: "3Nb5hk".to_string(),
            title: Some(" ".to_string()),
            ..case("", serde_json::json!({}), None)
        };
        let merged = [helpdesk, untitled];
        assert_eq!(
            merge_note(&merged, "same intrusion on WIN-HR-02", 0),
            "Merged cases \"helpdesk$ added to admins\" (3Nb5g1), 3Nb5hk into this case. \
             Reason: same intrusion on WIN-HR-02"
        );
        assert_eq!(
            merge_note(&merged[..1], "", 0),
            "Merged cases \"helpdesk$ added to admins\" (3Nb5g1) into this case"
        );
        assert_eq!(
            merge_note(&merged[..1], "one chain", 2),
            "Merged cases \"helpdesk$ added to admins\" (3Nb5g1) into this case. \
             2 of their entities are not listed here: a case lists at most 25. Reason: one chain"
        );
    }

    #[test]
    fn test_detection_facets_count_cases_that_pass_the_other_filters() {
        use config::meta::alerts::incidents::IncidentAlertGroup;
        let group = |id: &str| IncidentAlertGroup {
            alert_id: id.to_string(),
            alert_name: format!("{id}_rule"),
            count: 3,
        };
        let spray = case(
            "Password spray on 10.0.0.9",
            serde_json::json!({"security_ip": "10.0.0.9"}),
            None,
        );
        let travel = case(
            "Impossible travel",
            serde_json::json!({"security_user": "ana@acme"}),
            None,
        );
        let rows = vec![
            (&spray, vec![group("spray"), group("sqli")]),
            (&travel, vec![group("travel")]),
        ];
        let all = count_facets(&rows, None, None);
        assert_eq!(all.len(), 3);
        assert!(all.iter().all(|f| f.count == 1 && f.title == f.alert_name));
        let on_ip = count_facets(&rows, None, Some("10.0.0.9"));
        let ids: Vec<&str> = on_ip.iter().map(|f| f.alert_id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["spray", "sqli"],
            "a detection without matching cases is not offered"
        );
        let twice = vec![
            (&spray, vec![group("sqli")]),
            (&travel, vec![group("sqli")]),
        ];
        assert_eq!(count_facets(&twice, None, None)[0].count, 2);
    }

    #[test]
    fn test_text_and_entity_match_the_case_not_its_detection_id() {
        let c = case(
            "Kerberoasting on svc-sql",
            serde_json::json!({"security_user": "svc-sql@corp", "security_detection": "31xyz"}),
            Some("ana@acme.io"),
        );
        assert!(case_matches(&c, Some("kerberoast"), None, &[]));
        assert!(case_matches(&c, Some("ana@"), None, &[]));
        assert!(case_matches(&c, None, Some("svc-sql"), &[]));
        assert!(!case_matches(&c, None, Some("31xyz"), &[]));
        assert!(!case_matches(&c, Some("kerberoast"), Some("dave"), &[]));
        assert!(case_matches(&c, None, None, &[]));
        let spray = [
            "Entra_ID_Password_Spray_Followed_By_A_Successful_Sign-In__entra_signin".to_string(),
        ];
        assert!(!case_matches(&c, Some("password spray"), None, &[]));
        assert!(case_matches(&c, Some("password spray"), None, &spray));
    }

    #[test]
    fn test_bulk_changes_are_checked_before_they_run() {
        let req = |action, verdict, reason: Option<&str>| BulkRequest {
            ids: vec!["a".to_string()],
            action,
            verdict,
            reason: reason.map(str::to_string),
            assigned_to: Some(" ".to_string()),
            team: None,
            severity: None,
            status: Some("resolved".to_string()),
            include_high: false,
            suppress_minutes: None,
        };
        assert!(change_of(&req(BulkAction::Close, None, Some("noise"))).is_err());
        assert!(matches!(
            change_of(&req(BulkAction::Close, Some(CaseVerdict::Benign), Some(" noise "))),
            Ok(Change::Close(CaseVerdict::Benign, r)) if r == "noise"
        ));
        assert!(matches!(
            change_of(&req(BulkAction::Assign, None, None)),
            Ok(Change::Assign(None))
        ));
        assert!(change_of(&req(BulkAction::Priority, None, None)).is_err());
        assert!(change_of(&req(BulkAction::Status, None, None)).is_err());
    }

    #[test]
    fn test_a_close_leaves_p1_and_p2_open_unless_they_are_included() {
        let close = Change::Close(CaseVerdict::Benign, "office NAT".to_string());
        let with = |severity: &str, status: &str| alert_incidents::Model {
            severity: severity.to_string(),
            status: status.to_string(),
            ..case("Spray", serde_json::json!({}), None)
        };
        assert!(held_back(&close, &with("P1", "open"), false));
        assert!(held_back(&close, &with("P2", "acknowledged"), false));
        assert!(!held_back(&close, &with("P3", "open"), false));
        assert!(!held_back(&close, &with("P1", "open"), true));
        assert!(!held_back(&close, &with("P1", "resolved"), false));
        assert!(!held_back(
            &Change::Assign(None),
            &with("P1", "open"),
            false
        ));
        let mut out = BulkResponse::default();
        out.skip(
            "p1".to_string(),
            "P1".to_string(),
            Some("185.220.101.47".to_string()),
        );
        out.record("p3".to_string(), Some("P3".to_string()), Ok(()));
        out.record("gone".to_string(), None, Err("Case not found".to_string()));
        let body = serde_json::to_value(&out).unwrap();
        assert_eq!(body["skipped"][0]["reason"], "high_priority");
        assert_eq!(body["skipped"][0]["entity"], "185.220.101.47");
        assert_eq!(body["updated"], serde_json::json!(["p3"]));
        assert_eq!(body["failed"][0]["id"], "gone");
        let outcomes: Vec<&str> = body["results"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["outcome"].as_str().unwrap())
            .collect();
        assert_eq!(outcomes, ["skipped", "updated", "failed"]);
    }

    #[test]
    fn test_only_a_benign_close_suppresses_and_for_a_week_at_most() {
        let req = |action, verdict, minutes| BulkRequest {
            ids: vec!["a".to_string()],
            action,
            verdict,
            reason: Some("noise".to_string()),
            assigned_to: None,
            team: None,
            severity: None,
            status: None,
            include_high: false,
            suppress_minutes: minutes,
        };
        assert_eq!(
            suppression_of(&req(BulkAction::Close, Some(CaseVerdict::Benign), None)),
            Ok(None)
        );
        assert_eq!(
            suppression_of(&req(
                BulkAction::Close,
                Some(CaseVerdict::Benign),
                Some(240)
            )),
            Ok(Some(240))
        );
        assert!(
            suppression_of(&req(
                BulkAction::Close,
                Some(CaseVerdict::Benign),
                Some(MAX_TRIAGE_SUPPRESSION_MINUTES + 1)
            ))
            .is_err()
        );
        assert!(
            suppression_of(&req(
                BulkAction::Close,
                Some(CaseVerdict::TruePositive),
                Some(60)
            ))
            .is_err()
        );
        assert!(suppression_of(&req(BulkAction::Assign, None, Some(60))).is_err());
    }

    fn listed(model: &alert_incidents::Model) -> Incident {
        serde_json::from_value(serde_json::json!({
            "id": model.id,
            "org_id": model.org_id,
            "status": "open",
            "severity": "P2",
            "first_alert_at": 1,
            "last_alert_at": 1,
            "alert_count": 1,
            "created_at": 1,
            "updated_at": 1,
            "group_values": model.group_values,
        }))
        .unwrap()
    }

    #[test]
    fn test_a_listed_case_names_its_entity_and_its_rolled_up_ones() {
        let model = case(
            "Kerberos on 10.20.13.155",
            serde_json::json!({"security_ip": "10.20.13.155", "security_detection": "sigma:k"}),
            None,
        );
        let item = search_item(listed(&model), None, QueueFields::default());
        assert_eq!(item.entity.as_deref(), Some("10.20.13.155"));
        assert_eq!(item.entity_kind.as_deref(), Some("ip"));
        assert_eq!(item.entities.len(), 1);
        let body = serde_json::to_value(&item).unwrap();
        assert_eq!(
            body["id"], "2abc",
            "the incident's own fields stay at the top level"
        );
        assert_eq!(body["entity"], "10.20.13.155");

        let mut rolled = serde_json::json!({});
        cases::list_entity(
            &mut rolled,
            &cases::entity_from("host", "WIN-ENG-004").unwrap(),
        );
        let model = case("Beaconing", rolled, None);
        assert!(case_matches(&model, None, Some("win-eng"), &[]));
        let item = search_item(listed(&model), None, QueueFields::default());
        assert_eq!(item.entity, None);
        assert_eq!(
            item.entities,
            [CaseEntity {
                kind: "host".to_string(),
                value: "win-eng-004".to_string()
            }]
        );
    }

    #[test]
    fn test_ids_and_lists_are_trimmed_and_deduplicated() {
        let ids = [
            "a".to_string(),
            " a ".to_string(),
            String::new(),
            "b".to_string(),
        ];
        assert_eq!(dedup_ids(&ids), ["a", "b"]);
        assert_eq!(
            list_param(Some("open, acknowledged,,")),
            ["open", "acknowledged"]
        );
        assert!(list_param(None).is_empty());
    }

    /// Makes `email` a member of `org`, as the user caches hold one.
    pub(in crate::request::security) fn org_member(org: &str, email: &str) {
        common::infra::config::USERS.insert(
            email.to_string(),
            infra::table::users::UserRecord {
                email: email.to_string(),
                first_name: "F".to_string(),
                last_name: "L".to_string(),
                password: "hash".to_string(),
                salt: "salt".to_string(),
                is_root: false,
                password_ext: None,
                user_type: config::meta::user::UserType::Internal,
                created_at: 0,
                updated_at: 0,
                must_reset_password: false,
                password_reset_reason: None,
                flagged_at: None,
                password_updated_at: None,
            },
        );
        common::infra::config::ORG_USERS.insert(
            format!("{org}/{email}"),
            infra::table::org_users::OrgUserRecord::new(
                org,
                email,
                config::meta::user::UserRole::Admin,
                "token",
                None,
            ),
        );
    }

    fn caller(user: &str) -> Headers<UserEmail> {
        Headers(UserEmail {
            user_id: user.to_string(),
        })
    }

    async fn p1_case(org: &str) -> String {
        let now = config::utils::time::now_micros();
        let activity = infra::table::alert_incidents::CaseActivity {
            first_event_at: now,
            last_event_at: now,
            historical: false,
        };
        infra::table::alert_incidents::create_security_case(
            org,
            "P1",
            serde_json::json!({}),
            "AlertId",
            activity,
            Some("Handoff".into()),
            None,
        )
        .await
        .unwrap()
        .id
    }

    #[tokio::test]
    async fn a_handoff_needs_a_note_needs_triage_and_moves_the_ack() {
        use axum::http::StatusCode;

        crate::request::security::tests::meta_store().await;
        let org = format!("handoff_{}", config::ider::ksuid());
        let (dana, lee, reader) = ("dana@handoff.io", "lee@handoff.io", "reader@handoff.io");
        for user in [dana, lee] {
            org_member(&org, user);
            crate::request::security::tests::grant(user, &["GET", "PUT"]);
        }
        crate::request::security::tests::grant(reader, &["GET"]);
        let case = p1_case(&org).await;
        infra::table::alert_incidents::update_assigned_to(&org, &case, Some(dana))
            .await
            .unwrap();
        infra::table::alert_incidents::acknowledge(&org, &case, dana)
            .await
            .unwrap();
        let hand = |user: &'static str, req: HandoffRequest| {
            hand_off_case(Path((org.clone(), case.clone())), caller(user), Json(req))
        };
        let to_lee = |note: Option<&str>| HandoffRequest {
            assigned_to: Some(lee.to_string()),
            team: None,
            note: note.map(str::to_string),
        };

        assert_eq!(
            hand(dana, to_lee(None)).await.status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            hand(reader, to_lee(Some("shift change"))).await.status(),
            StatusCode::FORBIDDEN,
            "only Security triage hands a case off"
        );
        let unknown_team = HandoffRequest {
            team: Some("no-such-team".into()),
            ..to_lee(Some("x"))
        };
        assert_eq!(
            hand(dana, unknown_team).await.status(),
            StatusCode::BAD_REQUEST
        );

        let resp = hand(dana, to_lee(Some("shift change"))).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["ack_moved"], true, "{body}");
        let after = infra::table::alert_incidents::get_rw(&org, &case)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(after.assigned_to.as_deref(), Some(lee));
        assert_eq!(after.acknowledged_by.as_deref(), Some(lee));
        assert!(after.handed_off_at.is_some());
        assert_eq!(
            after.sla_ack_due_at, None,
            "the first assignment met the ack"
        );
        let events = infra::table::incident_events::get(&org, &case)
            .await
            .unwrap();
        assert!(
            events.iter().any(|e| serde_json::to_string(e)
                .unwrap()
                .contains("Handed off to lee@handoff.io: shift change")),
            "the note is on the timeline"
        );
    }

    #[tokio::test]
    async fn a_team_handoff_and_the_team_search_read_the_callers_teams() {
        use axum::http::StatusCode;
        use o2_enterprise::enterprise::security::queue::SecurityTeam;

        crate::request::security::tests::meta_store().await;
        let org = format!("teamq_{}", config::ider::ksuid());
        let (dana, lee) = ("dana@teamq.io", "lee@teamq.io");
        for user in [dana, lee] {
            org_member(&org, user);
            crate::request::security::tests::grant(user, &["GET", "PUT"]);
        }
        let teams = vec![SecurityTeam {
            id: "cloud".into(),
            name: "Cloud".into(),
            members: vec![lee.into()],
        }];
        db::organization::update_org_setting(&org, move |data| {
            data.security_queue.teams = teams;
            true
        })
        .await
        .unwrap();
        let case = p1_case(&org).await;
        p1_case(&org).await;
        let req = HandoffRequest {
            assigned_to: None,
            team: Some("cloud".into()),
            note: None,
        };
        let resp = hand_off_case(Path((org.clone(), case.clone())), caller(dana), Json(req)).await;
        assert_eq!(resp.status(), StatusCode::OK, "a first team needs no note");

        let search = |user: &'static str, query: CaseSearchQuery| {
            search_cases(Path(org.clone()), Query(query), caller(user))
        };
        let ids = |resp: Response| async move {
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
            body["incidents"]
                .as_array()
                .unwrap()
                .iter()
                .map(|c| c["id"].as_str().unwrap().to_string())
                .collect::<Vec<_>>()
        };
        let mine = |team: &str| CaseSearchQuery {
            team: Some(team.to_string()),
            ..Default::default()
        };
        assert_eq!(
            ids(search(lee, mine("mine")).await).await,
            std::slice::from_ref(&case)
        );
        assert!(
            ids(search(dana, mine("mine")).await).await.is_empty(),
            "dana is in no team"
        );
        assert_eq!(ids(search(dana, mine("none")).await).await.len(), 1);

        let soon = CaseSearchQuery {
            sla: Some("due_soon".into()),
            sort: Some("sla".into()),
            ..Default::default()
        };
        assert_eq!(
            ids(search(dana, soon).await).await.len(),
            2,
            "both P1 cases are due within the hour lead"
        );
        let breached = CaseSearchQuery {
            sla: Some("breached".into()),
            ..Default::default()
        };
        assert!(ids(search(dana, breached).await).await.is_empty());
        let bad = CaseSearchQuery {
            sla: Some("late".into()),
            ..Default::default()
        };
        assert_eq!(search(dana, bad).await.status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn only_a_move_between_two_owners_is_a_bulk_handoff() {
        let mut model = case("Beaconing", serde_json::json!({}), Some("a@acme.io"));
        let to = |user: Option<&str>| Change::Assign(user.map(str::to_string));
        assert!(hands_off_by(&to(Some("b@acme.io")), &model));
        assert!(!hands_off_by(&to(None), &model));
        assert!(!hands_off_by(&Change::Team(Some("cloud".into())), &model));
        model.team = Some("identity".into());
        assert!(hands_off_by(&Change::Team(Some("cloud".into())), &model));
        assert!(!hands_off_by(
            &Change::Priority(IncidentSeverity::P1),
            &model
        ));
    }

    #[test]
    fn a_mixed_bulk_assign_notes_and_moves_acks_only_on_the_cases_it_hands_off() {
        let to_lee = Change::Assign(Some("lee@acme.io".into()));
        let alices = case("Beaconing", serde_json::json!({}), Some("alice@acme.io"));
        let mut lees = case("Spray", serde_json::json!({}), Some("lee@acme.io"));
        lees.acknowledged_by = Some("dana@acme.io".into());
        lees.status = "acknowledged".into();
        let unowned = case("Scan", serde_json::json!({}), None);
        let note = Some("shift change");
        assert_eq!(bulk_handoff_note(&to_lee, &alices, note), note);
        assert_eq!(
            bulk_handoff_note(&to_lee, &lees, note),
            None,
            "already Lee's"
        );
        assert_eq!(
            bulk_handoff_note(&to_lee, &unowned, note),
            None,
            "a first assignment"
        );
    }

    #[test]
    fn the_sla_filter_takes_known_states_and_the_due_sort_puts_no_clock_last() {
        assert_eq!(
            sla_states(Some("breached,due_soon")).unwrap(),
            [SlaState::Breached, SlaState::DueSoon]
        );
        assert!(sla_states(Some("late")).is_err());
        let now = 1_000_000_000;
        let mut late = case("a", serde_json::json!({}), None);
        late.id = "late".into();
        late.sla_resolve_due_at = Some(now - 1);
        let mut later = late.clone();
        later.id = "later".into();
        later.sla_resolve_due_at = Some(now + 10);
        let mut none = late.clone();
        none.id = "none".into();
        none.sla_resolve_due_at = None;
        let sorted = by_due_time(vec![none, later, late], now, 60);
        let order: Vec<&str> = sorted.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(order, ["late", "later", "none"]);
    }

    #[test]
    fn facet_candidates_keep_only_the_cases_the_sla_filter_lists() {
        let mut breached = case("a", serde_json::json!({}), None);
        breached.id = "breached".into();
        breached.sla_resolve_due_at = Some(90);
        let mut soon = breached.clone();
        soon.id = "soon".into();
        soon.sla_resolve_due_at = Some(130);
        let rows = vec![breached, soon];
        let none = HashMap::new();
        let kept = facet_candidates(rows.clone(), &[SlaState::Breached], None, &none, 100, 60);
        let ids: Vec<&str> = kept.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["breached"]);
        assert_eq!(facet_candidates(rows, &[], None, &none, 100, 60).len(), 2);
    }

    #[test]
    fn facet_candidates_keep_only_the_cases_the_response_filter_lists() {
        let mut waiting = case("a", serde_json::json!({}), None);
        waiting.id = "waiting".into();
        waiting.sla_resolve_due_at = Some(90);
        let mut other = waiting.clone();
        other.id = "other".into();
        let responses = HashMap::from([("waiting".to_string(), RESPONSE_NEEDS_APPROVAL)]);
        let kept = facet_candidates(
            vec![waiting, other],
            &[SlaState::Breached],
            Some(RESPONSE_NEEDS_APPROVAL),
            &responses,
            100,
            60,
        );
        let ids: Vec<&str> = kept.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["waiting"], "breached cases needing approval");
    }

    #[tokio::test]
    async fn a_failed_analyst_write_puts_the_team_back() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let restored = AtomicBool::new(false);
        let ok = || async { Ok::<(), String>(()) };
        let fail = || async { Err::<(), String>("db".into()) };
        let restore = async {
            restored.store(true, Ordering::SeqCst);
            Ok(())
        };
        let out = write_owners(Some(ok()), Some(fail()), restore).await;
        assert_eq!(out, Err("db".to_string()));
        assert!(restored.load(Ordering::SeqCst), "the team change is undone");

        let analyst_ran = AtomicBool::new(false);
        let analyst = async {
            analyst_ran.store(true, Ordering::SeqCst);
            Ok(())
        };
        let out = write_owners(Some(fail()), Some(analyst), ok()).await;
        assert!(out.is_err());
        assert!(!analyst_ran.load(Ordering::SeqCst), "nothing else moves");
        let no_team = None::<std::future::Ready<Result<(), String>>>;
        assert_eq!(write_owners(no_team, Some(ok()), fail()).await, Ok(()));
    }

    #[test]
    fn the_sla_clocks_read_org_settings_under_the_db_crates_key() {
        assert_eq!(
            infra::table::alert_incidents::ORG_SETTINGS_KEY_PREFIX,
            db::organization::ORG_SETTINGS_KEY_PREFIX
        );
    }
}
