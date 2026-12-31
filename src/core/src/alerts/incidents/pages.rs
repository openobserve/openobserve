// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

//! One AutoObserve incident's page: its severity, what raises it, and the page that covers it.

use config::meta::{alerts::priority::AlertPriority, oncall::PageContact};
use infra::table::{alert_incidents::SeverityPlan, entity::alert_incidents::Model, kv_store};
use o2_enterprise::enterprise::{
    autoobserve::{
        names::{decision_kinds, kv::PAGE_OWED_PREFIX},
        plugins::stream::page_cohort_max_age_us,
        severity::{
            AlertUse, PageReason, PageRecord, STOPS_WINDOW_US, SeverityFacts, decide, owed_key,
            page_records, save_first_page_record, save_page_record, stops_around,
        },
    },
    slack::insights::copy::reason_sentence,
};

use super::*;

/// What a page is routed on and says.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PageCall {
    pub title: String,
    /// Empty when every stream stopped: no one stream's or service's owner answers for that.
    pub streams: Vec<(String, String)>,
    pub service: Option<String>,
}

impl PageCall {
    fn of_finding(f: &FindingIncident) -> Self {
        Self {
            title: f.page_title.clone(),
            streams: f.streams.clone(),
            service: f.service().map(str::to_string),
        }
    }

    fn of_incident(incident: &Model) -> Self {
        let dim = |k: &str| Some(incident.group_values.get(k)?.as_str()?.to_string());
        let stream = dim(FINDING_STREAM_TYPE_DIMENSION).zip(dim(FINDING_STREAM_NAME_DIMENSION));
        Self {
            title: incident.title.clone().unwrap_or_default(),
            streams: stream.into_iter().collect(),
            service: None,
        }
    }

    /// The team set to take it, ahead of whoever owns its dimensions.
    pub(super) async fn chosen_team(&self, org: &str) -> anyhow::Result<Option<String>> {
        match autoobserve_page_team(org).await? {
            None if self.streams.is_empty() => {
                Ok(infra::table::oncall_routing_config::default_team(org).await?)
            }
            team => Ok(team),
        }
    }

    /// The dimensions it routes on.
    pub(super) async fn dimensions(&self, org: &str) -> HashMap<String, String> {
        let service = self.service.as_deref();
        crate::autoobserve::incidents::page_dimensions(org, &self.streams, service).await
    }
}

/// The stop incidents with an onset near one another, oldest first, and where their pages stand.
#[derive(Default)]
pub(super) struct Group {
    incidents: Vec<Model>,
    /// (incident, finding, onset) of every stop near the group's onset.
    stops: Vec<(String, String, i64)>,
    decisions: HashMap<String, PageRecord>,
    pages: HashMap<String, config::meta::oncall::Response>,
}

impl Group {
    async fn around(org: &str, at: i64, pager: &dyn FindingPager) -> anyhow::Result<Self> {
        // A late detection can join an incident up to a cohort's age after it opened.
        let since = at
            .saturating_sub(STOPS_WINDOW_US)
            .saturating_sub(page_cohort_max_age_us());
        let kind = AlertKind::AutoObserve.as_str();
        let mut incidents =
            infra::table::alert_incidents::created_with_alert_kind_since(org, kind, since).await?;
        incidents.retain(|i| finding_kind(i) == Some(decision_kinds::STREAM_SILENCE));
        let ids: Vec<String> = incidents.iter().map(|i| i.id.clone()).collect();
        let stops: Vec<_> = infra::table::alert_incidents::incident_alerts_rw(&ids)
            .await?
            .into_iter()
            .filter(|l| l.alert_kind == kind)
            .filter(|l| (l.alert_fired_at - at).abs() <= STOPS_WINDOW_US)
            .map(|l| (l.incident_id, l.alert_id, l.alert_fired_at))
            .collect();
        let near: HashSet<&str> = stops.iter().map(|(id, ..)| id.as_str()).collect();
        incidents.retain(|i| near.contains(i.id.as_str()));
        incidents.reverse();
        let ids: Vec<String> = incidents.iter().map(|i| i.id.clone()).collect();
        Ok(Self {
            decisions: page_records(org, &ids).await?,
            pages: pager.records(org, &ids).await?,
            incidents,
            stops,
        })
    }

    /// Reads an incident the group may not hold: one just opened, or a service's.
    async fn add(&mut self, incident: &Model, pager: &dyn FindingPager) -> anyhow::Result<()> {
        if let Some(read) = self.incidents.iter_mut().find(|i| i.id == incident.id) {
            // Someone may have resolved it since the group was read.
            *read = incident.clone();
            return Ok(());
        }
        let (org, ids) = (&incident.org_id, [incident.id.clone()]);
        self.decisions.extend(page_records(org, &ids).await?);
        self.pages.extend(pager.records(org, &ids).await?);
        self.incidents.push(incident.clone());
        Ok(())
    }

    fn streams_of(&self, incident_id: &str) -> usize {
        let of = self.stops.iter().filter(|(id, ..)| id == incident_id);
        of.map(|(_, stop, _)| stop).collect::<HashSet<_>>().len()
    }

    /// The open incidents to settle with `own`: those a raise would ring first, then the oldest.
    fn sharing(&self, own: &str, span: Option<(i64, i64)>) -> Vec<Model> {
        let shares = |i: &Model| {
            span.is_some_and(|(from, to)| {
                self.stops
                    .iter()
                    .any(|(id, _, at)| *id == i.id && (from..=to).contains(at))
            })
        };
        let mut open: Vec<Model> = self
            .incidents
            .iter()
            .filter(|i| i.status != "resolved" && (i.id == own || shares(i)))
            .cloned()
            .collect();
        open.sort_by_key(|i| {
            let decided = self.decisions.get(&i.id);
            decided.is_some_and(|d| d.covered_by.is_some())
        });
        open
    }

    /// Another incident of the 30-minute group in `span` whose open page already tells `team` at
    /// `severity`.
    fn cover(
        &self,
        incident_id: &str,
        (team, severity): (&str, AlertPriority),
        span: Option<(i64, i64)>,
    ) -> Option<String> {
        let onsets = |id: &str| -> Vec<i64> {
            let of = self.stops.iter().filter(|(i, ..)| i == id);
            of.map(|(.., at)| *at).collect()
        };
        let own = onsets(incident_id);
        let together = |i: &Model| {
            onsets(&i.id).iter().any(|at| {
                span.is_none_or(|(from, to)| (from..=to).contains(at))
                    && own.iter().any(|o| (o - at).abs() <= STOPS_WINDOW_US)
            })
        };
        let covers = |i: &&Model| {
            let told = |p: &config::meta::oncall::Response| {
                p.closed_at.is_none()
                    && !p.state.is_terminal()
                    && p.team_id.as_deref() == Some(team)
                    && p.priority <= severity.to_i32()
            };
            let nobody = |d: &PageRecord| d.contact == Some(PageContact::NoSteps);
            i.id != incident_id
                && together(i)
                && self.pages.get(&i.id).is_some_and(told)
                && !self.decisions.get(&i.id).is_some_and(nobody)
        };
        self.incidents.iter().find(covers).map(|i| i.id.clone())
    }
}

/// A finding's severity, and the group it was decided in.
pub(super) struct Decision {
    pub page: PageRecord,
    pub group: Group,
    /// The onsets of the stops that share the decision.
    span: Option<(i64, i64)>,
}

/// Decides once per act; alert use is read only when no other rule matched.
pub(super) async fn decision_for(
    f: &FindingIncident,
    pager: &dyn FindingPager,
) -> anyhow::Result<Decision> {
    let kind = f.dimensions.get(FINDING_KIND_DIMENSION);
    let kind = kind.map(String::as_str).unwrap_or_default();
    let (mut group, mut together, mut outage) = (Group::default(), 0, None);
    if kind == decision_kinds::STREAM_SILENCE {
        group = Group::around(&f.org_id, f.triggered_at, pager).await?;
        let mut stops: Vec<(String, i64)> = f.facts.peers.clone();
        stops.push((f.subject_id.clone(), f.triggered_at));
        stops.extend(group.stops.iter().map(|(_, stop, at)| (stop.clone(), *at)));
        (together, outage) = stops_around(&stops, f.triggered_at);
    }
    let mut facts = SeverityFacts {
        kind,
        whole_deployment: f.facts.whole_deployment,
        org_all_stopped: f.facts.org_all_stopped(),
        streams_in_window: together,
        alert_use: AlertUse::Unknown,
    };
    let mut decided = decide(&facts);
    if decided.reason == PageReason::AlertUnknown {
        facts.alert_use = pager.alert_use(&f.org_id, &f.streams).await;
        decided = decide(&facts);
    }
    let near = (
        f.triggered_at.saturating_sub(STOPS_WINDOW_US),
        f.triggered_at.saturating_add(STOPS_WINDOW_US),
    );
    let span = match decided.reason {
        PageReason::StreamsStopped => outage,
        PageReason::WholeDeployment | PageReason::OrgStopped => Some(near),
        _ => None,
    };
    Ok(Decision {
        page: PageRecord::of(decided, together),
        group,
        span,
    })
}

/// Saved before an act's first effect and dropped once all of it is done, so the on-call sweep
/// settles again what a crash or a failure cut short.
pub(super) async fn save_owed(f: &FindingIncident) -> anyhow::Result<Vec<u8>> {
    let owed = serde_json::to_vec(f)?;
    let key = owed_key(&f.subject_id, f.triggered_at);
    kv_store::set(&f.org_id, &key, &owed).await?;
    Ok(owed)
}

pub(super) async fn drop_owed(f: &FindingIncident, owed: &[u8]) -> anyhow::Result<()> {
    let key = owed_key(&f.subject_id, f.triggered_at);
    kv_store::compare_and_delete(&f.org_id, &key, owed).await?;
    Ok(())
}

/// Sends or raises what the decision asks of the group's open incidents: `own`'s record, if any,
/// and whether every page went out.
pub(super) async fn settle_pages(
    f: &FindingIncident,
    own: &Model,
    decision: Decision,
    pager: &dyn FindingPager,
    turn: &FindingTurn,
) -> anyhow::Result<(Option<config::meta::oncall::Response>, bool)> {
    let Decision {
        mut page,
        mut group,
        span,
    } = decision;
    group.add(own, pager).await?;
    // The group was read before the incident held this stop.
    let stop = (own.id.clone(), f.subject_id.clone(), f.triggered_at);
    group.stops.push(stop);
    if span.is_none() {
        let streams = group.streams_of(&own.id).max(f.streams.len());
        page.streams = u32::try_from(streams).unwrap_or(u32::MAX);
    }
    link_record(&f.org_id, &own.id, &group, pager, turn).await?;
    let (mut settled, mut whole) = (Ok(()), true);
    for incident in group.sharing(&own.id, span) {
        let is_own = incident.id == own.id;
        let Some(due) = page_due(&incident, is_own, &page, &group).await? else {
            continue;
        };
        let mut call = if is_own {
            PageCall::of_finding(f)
        } else {
            PageCall::of_incident(&incident)
        };
        if due.reason == PageReason::WholeDeployment {
            call.streams.clear();
            call.service = None;
        }
        match send_page(&incident, &call, due, span, &mut group, pager, turn).await {
            Err(e) if is_own => settled = Err(e),
            Err(e) => {
                whole = false;
                log::warn!(
                    "[incidents] raising {}/{} failed, the on-call sweep retries it: {e:#}",
                    f.org_id,
                    incident.id
                );
            }
            Ok(()) => {}
        }
    }
    settled?;
    Ok((group.pages.remove(&own.id), whole))
}

/// Settles the acts an earlier attempt left unfinished; `on` is the org's paging switch.
pub(super) async fn finish_owed_pages_with(
    org: &str,
    on: bool,
    pager: &dyn FindingPager,
    turns: &dyn FindingTurns,
) -> anyhow::Result<()> {
    for key in kv_store::list_primary(org, PAGE_OWED_PREFIX).await? {
        if let Err(e) = finish_owed(org, &key, on, pager, turns).await {
            log::error!("[incidents] {org}: the pages owed at {key} were not sent: {e:#}");
        }
    }
    Ok(())
}

/// The incident pages that use up the daily limit: P2 stream stops that opened at P2.
pub(super) async fn limited_pages(org: &str, incidents: Vec<Model>) -> anyhow::Result<Vec<String>> {
    let ids: Vec<String> = incidents.iter().map(|i| i.id.clone()).collect();
    let decisions = page_records(org, &ids).await?;
    let counts = |i: &Model| match decisions.get(&i.id) {
        Some(page) => page.counts_toward_limit,
        // Paged before decisions were saved, when every page used the limit.
        None => finding_kind(i) != Some(decision_kinds::SERVICE_ERRORS),
    };
    Ok(incidents.into_iter().filter(counts).map(|i| i.id).collect())
}

pub(super) fn incident_severity(
    p: AlertPriority,
) -> config::meta::alerts::incidents::IncidentSeverity {
    let severity =
        o2_enterprise::enterprise::alerts::incidents::determine_severity(Some(p.as_str()));
    severity.parse().unwrap_or_default()
}

/// The incident's page record names it, which a crash between paging and linking can leave out.
async fn link_record(
    org: &str,
    incident_id: &str,
    group: &Group,
    pager: &dyn FindingPager,
    turn: &FindingTurn,
) -> anyhow::Result<()> {
    if let Some(record) = group.pages.get(incident_id)
        && record.incident_id.is_none()
    {
        turn.held("linking the on-call record")?;
        pager.attach(org, &record.id, incident_id).await?;
    }
    Ok(())
}

/// What an incident is owed under the group's decision; siblings are only ever raised.
async fn page_due(
    incident: &Model,
    is_own: bool,
    decided: &PageRecord,
    group: &Group,
) -> anyhow::Result<Option<PageRecord>> {
    let now = config::utils::time::now_micros();
    let sent = group.pages.get(&incident.id);
    let saved = group.decisions.get(&incident.id);
    let unsent = (is_own || saved.is_none())
        && sent.is_none()
        && budgeted_page(&incident.org_id, &incident.id)
            .await?
            .is_none();
    let mut saved = match saved {
        Some(saved) => saved.clone(),
        None if unsent => {
            let opened = opened_at(&incident.id).await?;
            // One opened above the group's level is paged by its own act, which is still owed.
            let due = is_own || !opened.is_more_urgent_than(decided.severity);
            return Ok(due.then(|| PageRecord {
                raised: decided.severity.is_more_urgent_than(opened),
                raised_at: decided.severity.is_more_urgent_than(opened).then_some(now),
                ..decided.clone()
            }));
        }
        // One paged or held before decisions were saved opened at P2 and used the daily limit.
        None => PageRecord {
            severity: AlertPriority::P2,
            counts_toward_limit: sent.is_some(),
            ..decided.clone()
        },
    };
    if decided.severity.is_more_urgent_than(saved.severity) {
        return Ok(Some(PageRecord {
            severity: decided.severity,
            reason: decided.reason,
            streams: decided.streams,
            raised: true,
            raised_at: Some(now),
            ..saved
        }));
    }
    if is_own && saved.reason == decided.reason && decided.streams > saved.streams {
        saved.streams = decided.streams;
        save_page_record(&incident.org_id, &incident.id, &saved).await?;
    }
    // A raise is saved before it rings, so one cut short there is asked for again.
    let ringing = saved.raised && sent.is_none_or(|page| page.closed_at.is_none());
    Ok((saved.covered_by.is_none() && (unsent || ringing)).then_some(saved))
}

/// Read from its first firing: an act cut short may have raised the incident itself since.
async fn opened_at(incident_id: &str) -> anyhow::Result<AlertPriority> {
    let links = infra::table::alert_incidents::get_incident_alerts_rw(incident_id).await?;
    let first = links.into_iter().min_by_key(|l| l.created_at);
    let level = first.and_then(|l| l.severity?.parse().ok());
    Ok(level.unwrap_or(AlertPriority::P2))
}

/// Every step repeats safely, so an act can start over.
async fn send_page(
    incident: &Model,
    call: &PageCall,
    mut page: PageRecord,
    span: Option<(i64, i64)>,
    group: &mut Group,
    pager: &dyn FindingPager,
    turn: &FindingTurn,
) -> anyhow::Result<()> {
    turn.held("paging")?;
    let (org, id) = (&incident.org_id, &incident.id);
    let sent = group.pages.get(id).cloned();
    let saved = group.decisions.get(id);
    if page.raised && saved.is_none_or(|s| page.severity.is_more_urgent_than(s.severity)) {
        // Not at a level it opened at or was decided: a person may have lowered it since.
        raise_incident(org, id, &page).await?;
        if sent
            .as_ref()
            .is_some_and(|r| r.priority <= page.severity.to_i32())
        {
            page.raised_at = None;
        }
    } else if let Some(told) = sent
        .as_ref()
        .filter(|r| r.priority <= page.severity.to_i32())
    {
        // It is at its level, so only its timer can still be missing.
        pager.raise(org, &told.id, page.severity).await?;
        return Ok(());
    }
    page.team_id = match &sent {
        Some(record) => record.team_id.clone(),
        None => pager.team_for(org, call).await?,
    };
    page.covered_by = match page.team_id.as_deref().filter(|_| is_loud_stop(&page)) {
        Some(team) => group.cover(id, (team, page.severity), span),
        None => None,
    };
    let limited = page.covered_by.is_none() && sent.is_none() && !page.raised && is_limited(&page);
    if limited && saved.is_none() {
        turn.held("paging")?;
        // Before the limit's marker, which alone reads as a page held before decisions were saved.
        let first = save_first_page_record(org, id, &page).await?;
        anyhow::ensure!(first, "{org}/{id} was decided meanwhile; the act retries");
    }
    let held = limited && page_budget_holds(org, id, pager, turn).await?;
    let silent = held || page.covered_by.is_some();
    // An owner isn't rung again, so what the page did for them stands.
    let owned = sent.as_ref().is_some_and(|r| !r.state.is_escalating());
    if !silent && !owned {
        page.contact = match page.team_id.as_deref() {
            Some(team) => pager.contact(org, team, page.severity).await,
            None => None,
        };
    }
    page.counts_toward_limit |= limited && !silent;
    turn.held("paging")?;
    // Saved first: the room's message about the page says how the team was contacted.
    save_page_record(org, id, &page).await?;
    group.decisions.insert(id.clone(), page.clone());
    if silent {
        return Ok(());
    }
    let record = match sent {
        Some(record) if page.raised => pager.raise(org, &record.id, page.severity).await?,
        Some(record) => Some(record),
        None => {
            let routed = pager.route(org, id, call, page.severity).await;
            if let Some(e) = routed.error {
                return Err(e);
            }
            routed.record
        }
    };
    group
        .pages
        .extend(record.map(|record| (id.clone(), record)));
    Ok(())
}

/// A no-op on an incident already at that severity, as a new one is.
async fn raise_incident(org: &str, id: &str, page: &PageRecord) -> anyhow::Result<()> {
    let to = incident_severity(page.severity);
    let why = reason_sentence(page.reason, page.streams);
    let plan = move |inputs: SeverityPlan<'_>| {
        let (from, to) = escalated_severity(inputs.current, Some(to), None)?;
        Some((
            to.to_string(),
            IncidentEvent::severity_upgrade(from, to, why),
        ))
    };
    infra::table::alert_incidents::replan_severity(org, id, plan).await?;
    Ok(())
}

/// Settles one owed act again, or drops it once it is too old for its page to help.
async fn finish_owed(
    org: &str,
    key: &str,
    on: bool,
    pager: &dyn FindingPager,
    turns: &dyn FindingTurns,
) -> anyhow::Result<()> {
    let Some(row) = kv_store::get_primary(org, key).await? else {
        return Ok(());
    };
    let age = config::utils::time::now_micros() - row.updated_at;
    let owed = serde_json::from_slice::<FindingIncident>(&row.value);
    let f = match owed {
        Ok(f) if on && age <= page_cohort_max_age_us() => f,
        owed => {
            let unread = owed.err();
            log::warn!(
                "[incidents] {org}: dropped the pages owed at {key}: paging on {on}, {age} us old, unreadable {unread:?}"
            );
            kv_store::compare_and_delete(org, key, &row.value).await?;
            return Ok(());
        }
    };
    let turn = turns.take(org, &finding_turn_key(&f)).await?;
    let done = async {
        // While this waited, its act may have finished it or the stream may have come back.
        let still = kv_store::get_primary(org, key).await?;
        if still.is_some_and(|r| r.value == row.value) {
            settle_finding(&f, &row.value, pager, &turn).await?;
        }
        Ok(())
    }
    .await;
    turn.end().await;
    done
}

fn finding_kind(incident: &Model) -> Option<&str> {
    incident.group_values.get(FINDING_KIND_DIMENSION)?.as_str()
}

fn is_stop(page: &PageRecord) -> bool {
    page.reason != PageReason::ServiceErrors
}

/// A stop loud enough to share one page per team; a P3 is its own message.
fn is_loud_stop(page: &PageRecord) -> bool {
    is_stop(page) && page.severity.to_i32() <= AlertPriority::P2.to_i32()
}

fn is_limited(page: &PageRecord) -> bool {
    is_stop(page) && page.severity == AlertPriority::P2
}
