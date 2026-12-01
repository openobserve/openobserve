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

use std::collections::{HashMap, HashSet};

use config::meta::{
    alerts::{
        incidents::{ActivityOrigin, IncidentEvent, IncidentEventType},
        priority::AlertPriority,
    },
    oncall::{MICROS_PER_MINUTE, Response, resolve_owner},
};
use infra::{
    db::{clock_micros, get_orm_client_rw},
    table::{
        alert_incidents::{self, CaseFence},
        entity::alert_incidents as incident,
        incident_events::{self, ReopenEffect},
        oncall_ownership, oncall_responses, oncall_teams,
    },
};
use o2_enterprise::enterprise::oncall::escalation::page_team_for_incident;
use sea_orm::{DatabaseTransaction, TransactionTrait};
use serde::Serialize;
use utoipa::ToSchema;

use super::declare::{self, DeclareError};

const PAGE_WINDOW: i64 = 15 * MICROS_PER_MINUTE;

#[derive(Debug, Serialize, ToSchema)]
pub struct TeamPage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_id: Option<String>,
    pub paged_at: i64,
    pub state: PageState,
}

impl TeamPage {
    fn new(paged_at: i64, response: Option<Response>) -> Self {
        let state = if response.is_some() {
            PageState::Sent
        } else {
            PageState::Pending
        };
        Self {
            response_id: response.map(|page| page.id),
            paged_at,
            state,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PageState {
    Pending,
    Sent,
}

pub(super) enum WorkflowPageOutcome {
    Applied(Option<String>),
    Pending,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct OwningTeams {
    pub teams: Vec<OwningTeam>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct OwningTeam {
    pub service: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub team_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub team_name: Option<String>,
    pub on_incident: bool,
}

struct RecordedPage {
    incident: incident::Model,
    transition: String,
}

struct PageCaller<'a> {
    actor: &'a str,
    may_page: bool,
    reservation_key: Option<&'a str>,
    origin: Option<&'a ActivityOrigin>,
}

struct Reservation {
    at: i64,
    transition: Option<String>,
}

struct SystemPage {
    page: TeamPage,
    settled: bool,
}

pub async fn page(org: &str, id: &str, team: &str, actor: &str) -> Result<TeamPage, DeclareError> {
    check_team(org, team).await?;
    let may_page = declare::may_page_team(org, actor, team).await?
        || is_paged_responder(org, id, actor).await?;
    let (paged_at, recorded) = reserve_page(org, id, team, actor, may_page).await?;
    let response = match recorded {
        Some(recorded) => {
            infra::race_point!("s38.team_page_committed");
            send(&recorded.incident, team, &recorded.transition).await
        }
        None => oncall_responses::open_for_incident_team(org, id, team).await?,
    };
    Ok(TeamPage::new(paged_at, response))
}

pub async fn page_as_system(
    org: &str,
    id: &str,
    team: &str,
    reservation_key: &str,
) -> Result<TeamPage, DeclareError> {
    Ok(
        page_as_system_with_origin(org, id, team, reservation_key, None)
            .await?
            .page,
    )
}

pub(super) async fn page_for_workflow(
    org: &str,
    id: &str,
    team: &str,
    reservation_key: &str,
    origin: &ActivityOrigin,
) -> Result<WorkflowPageOutcome, DeclareError> {
    let result = page_as_system_with_origin(org, id, team, reservation_key, Some(origin)).await?;
    Ok(if result.settled {
        WorkflowPageOutcome::Applied(result.page.response_id)
    } else {
        WorkflowPageOutcome::Pending
    })
}

pub async fn owning_teams(
    row: &incident::Model,
    services: &str,
) -> Result<OwningTeams, DeclareError> {
    let services = owning_team_services(services)?;
    let org = &row.org_id;
    let rules = oncall_ownership::list_cached(org).await?;
    let on_incident: HashSet<_> = oncall_responses::list_for_incident(org, &row.id)
        .await?
        .into_iter()
        .filter_map(|response| response.team_id)
        .chain(row.owner_team_id.iter().cloned())
        .collect();
    let mut dimensions: HashMap<_, _> = row
        .group_values
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(key, value)| Some((key.clone(), value.as_str()?.to_owned())))
        .collect();
    let mut teams = Vec::with_capacity(services.len());
    for service in services {
        dimensions.insert("service".to_owned(), service.to_owned());
        let team_id = resolve_owner(&rules, &dimensions).map(|rule| rule.team_id.clone());
        let team_name = match team_id.as_deref() {
            Some(id) => oncall_teams::get_cached(org, id)
                .await?
                .map(|team| team.name),
            None => None,
        };
        teams.push(OwningTeam {
            service: service.to_owned(),
            on_incident: team_id.as_ref().is_some_and(|id| on_incident.contains(id)),
            team_id,
            team_name,
        });
    }
    Ok(OwningTeams { teams })
}

pub(super) async fn reconcile(
    incident: &incident::Model,
    team: &str,
    transition: &str,
    actor: &str,
) -> anyhow::Result<()> {
    if incident.archived_at.is_some()
        || incident.status == "resolved"
        || incident.merged_into_id.is_some()
        || (incident.security_case && oncall_responses::is_automated_team_page(actor))
    {
        return Ok(());
    }
    if incident_events::completed_reopen_effects(&incident.org_id, &incident.id, transition)
        .await?
        .contains(&incident_events::ReopenEffect::TeamPage)
    {
        return Ok(());
    }
    infra::race_point!("s38.resync_before_page");
    send(incident, team, transition).await;
    Ok(())
}

fn owning_team_services(services: &str) -> Result<Vec<&str>, DeclareError> {
    let mut seen = HashSet::new();
    let mut names = Vec::new();
    for name in services.split(',').map(str::trim) {
        if name.is_empty() || name.chars().count() > 256 {
            return Err(DeclareError::BadRequest(
                "Each service name must be 1–256 characters".to_owned(),
            ));
        }
        if seen.insert(name) {
            names.push(name);
        }
        if names.len() > 20 {
            return Err(DeclareError::BadRequest(
                "Provide at most 20 services".to_owned(),
            ));
        }
    }
    Ok(names)
}

async fn is_paged_responder(org: &str, id: &str, actor: &str) -> Result<bool, DeclareError> {
    if !o2_enterprise::enterprise::oncall::is_enabled() {
        return Ok(false);
    }
    for page in oncall_responses::open_pages_held_by_incident(org, id).await? {
        if let Some(team) = page.team_id
            && declare::team_has_member(&team, actor).await?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

async fn check_team(org: &str, team: &str) -> Result<(), DeclareError> {
    if team.trim().is_empty() {
        return Err(DeclareError::BadRequest("Provide team_id".to_owned()));
    }
    if oncall_teams::get(org, team).await?.is_none() {
        return Err(DeclareError::Forbidden);
    }
    Ok(())
}

async fn page_as_system_with_origin(
    org: &str,
    id: &str,
    team: &str,
    reservation_key: &str,
    origin: Option<&ActivityOrigin>,
) -> Result<SystemPage, DeclareError> {
    check_team(org, team).await?;
    if reservation_key.is_empty() {
        return Err(DeclareError::BadRequest(
            "Provide a reservation key".to_owned(),
        ));
    }
    let caller = PageCaller {
        actor: origin.map_or("system", |origin| origin.actor_id.as_str()),
        may_page: true,
        reservation_key: Some(reservation_key),
        origin,
    };
    let (paged_at, recorded) = reserve(org, id, team, caller).await?;
    let (response, settled) = match recorded {
        Some(recorded) => {
            infra::race_point!("s38.team_page_committed");
            let response = send_reserved(&recorded.incident, team, &recorded.transition).await?;
            let settled = response.is_some()
                || incident_events::completed_reopen_effects(org, id, reservation_key)
                    .await?
                    .contains(&ReopenEffect::TeamPage);
            (response, settled)
        }
        None => (
            oncall_responses::open_for_incident_team(org, id, team).await?,
            true,
        ),
    };
    Ok(SystemPage {
        page: TeamPage::new(paged_at, response),
        settled,
    })
}

async fn reserve_page(
    org: &str,
    id: &str,
    team: &str,
    actor: &str,
    may_page: bool,
) -> Result<(i64, Option<RecordedPage>), DeclareError> {
    reserve(
        org,
        id,
        team,
        PageCaller {
            actor,
            may_page,
            reservation_key: None,
            origin: None,
        },
    )
    .await
}

async fn reserve(
    org: &str,
    id: &str,
    team: &str,
    caller: PageCaller<'_>,
) -> Result<(i64, Option<RecordedPage>), DeclareError> {
    let txn = get_orm_client_rw().await.begin().await?;
    let row = alert_incidents::get_locked(&txn, org, id)
        .await?
        .ok_or(DeclareError::NotFound)?;
    infra::race_point!("page_team_lock");
    if !caller.may_page
        && !row
            .assigned_to
            .as_deref()
            .is_some_and(|lead| lead.eq_ignore_ascii_case(caller.actor))
    {
        return Err(DeclareError::Forbidden);
    }
    CaseFence::check_locked(&row).map_err(|_| DeclareError::Forbidden)?;
    if row.security_case
        && (caller.reservation_key.is_some()
            || !crate::security::security_allowed(org, caller.actor, "PUT").await)
    {
        return Err(DeclareError::Forbidden);
    }
    if row.status == "resolved" || row.merged_into_id.is_some() {
        return Err(DeclareError::Conflict("Incident is closed"));
    }
    let now = clock_micros(&txn).await?;
    let Reservation { at, transition } = reserve_intent(&txn, &row, team, &caller, now).await?;
    txn.commit().await?;
    Ok((
        at,
        transition.map(|transition| RecordedPage {
            incident: row,
            transition,
        }),
    ))
}

async fn reserve_intent(
    txn: &DatabaseTransaction,
    row: &incident::Model,
    team: &str,
    caller: &PageCaller<'_>,
    now: i64,
) -> Result<Reservation, DeclareError> {
    let org = &row.org_id;
    let id = &row.id;
    let events = incident_events::get_with(txn, org, id).await?;
    if let Some(key) = caller.reservation_key {
        if let Some(previous) = reservation_for_key(&events, team, key) {
            return Ok(previous);
        }
        let handled = incident_events::completed_reopen_effects_with(txn, org, id, key).await?;
        if handled.contains(&ReopenEffect::TeamPage) {
            return Ok(Reservation {
                at: now,
                transition: None,
            });
        }
    }
    if let Some(recent) = events
        .iter()
        .rev()
        .find(|event| page_transition(event, team).is_some())
        && now.saturating_sub(recent.timestamp) < PAGE_WINDOW
    {
        if let Some(key) = caller.reservation_key {
            // A reclaimed run must keep the suppression decision after the window expires.
            incident_events::claim_reopen_effect_in(txn, org, id, key, ReopenEffect::TeamPage)
                .await?;
        }
        return Ok(Reservation {
            at: recent.timestamp,
            transition: None,
        });
    }
    let transition = caller
        .reservation_key
        .map_or_else(|| config::ider::generate_ulid(now), str::to_owned);
    let intent = IncidentEvent {
        timestamp: now,
        seq: 0,
        event_type: IncidentEventType::TeamPaged {
            team_id: team.to_owned(),
            actor: caller.actor.to_owned(),
            transition_id: transition.clone(),
        },
    };
    match caller.origin {
        Some(origin) => {
            incident_events::append_with_origin_in(txn, org, id, intent, origin).await?
        }
        None => incident_events::append_in(txn, org, id, intent).await?,
    };
    Ok(Reservation {
        at: now,
        transition: Some(transition),
    })
}

fn reservation_for_key(events: &[IncidentEvent], team: &str, key: &str) -> Option<Reservation> {
    let mut same_episode = true;
    for event in events.iter().rev() {
        if matches!(event.event_type, IncidentEventType::Reopened { .. }) {
            same_episode = false;
        }
        if page_transition(event, team) == Some(key) {
            return Some(Reservation {
                at: event.timestamp,
                transition: same_episode.then(|| key.to_owned()),
            });
        }
    }
    None
}

fn page_transition<'a>(event: &'a IncidentEvent, team: &str) -> Option<&'a str> {
    match &event.event_type {
        IncidentEventType::TeamPaged {
            team_id,
            transition_id,
            ..
        } if team_id == team => Some(transition_id),
        _ => None,
    }
}

async fn send(incident: &incident::Model, team: &str, transition: &str) -> Option<Response> {
    match send_reserved(incident, team, transition).await {
        Ok(page) => page,
        Err(error) => {
            log::warn!(
                "[incidents] team page pending for {}/{}/{team}: {error:#}",
                incident.org_id,
                incident.id
            );
            None
        }
    }
}

async fn send_reserved(
    incident: &incident::Model,
    team: &str,
    transition: &str,
) -> anyhow::Result<Option<Response>> {
    let org = &incident.org_id;
    let id = &incident.id;
    let dimensions = serde_json::from_value(incident.group_values.clone()).unwrap_or_default();
    let priority = incident.severity.parse().unwrap_or(AlertPriority::P3);
    let title = incident.title.as_deref().unwrap_or(id);
    oncall_responses::with_team_page_intent(
        org,
        id,
        incident.reopen_count,
        transition,
        page_team_for_incident(org, id, team, title, priority, &dimensions),
    )
    .await
}

#[cfg(test)]
pub(in crate::alerts::incidents) mod tests {
    use std::sync::Arc;

    use config::{
        meta::{
            alerts::incidents::KeyType,
            oncall::{
                Channel, EscalationTarget, LadderStep, MICROS_PER_MINUTE, PriorityRung,
                ResponderRole, SubjectRef, SubjectType,
            },
            triggers::TriggerModule,
        },
        utils::time::now_micros,
    };
    use infra::race::{Barriers, Order, in_both_orders};
    use o2_enterprise::enterprise::oncall::{escalation, with_oncall_enabled};
    use sea_orm::{ConnectionTrait, DatabaseBackend};

    pub(in crate::alerts::incidents) use super::super::declare::tests::initialize_meta_store;
    use super::*;

    const A: &str = "ana@example.invalid";
    const B: &str = "bea@example.invalid";
    const LOCK: &str = "page_team_lock";
    const OPEN_LOCK: &str = "declare.page_before_incident_lock";

    struct Fixture {
        org: String,
        incident: String,
        first: String,
        second: String,
    }

    impl Fixture {
        async fn new() -> Self {
            let org = config::ider::generate();
            let incident = Self::incident(&org).await;
            let first = Self::team(&org, "platform").await;
            let second = Self::team(&org, "storage").await;
            for actor in [A, B] {
                oncall_teams::add_member(&first, actor).await.unwrap();
            }
            Self {
                org,
                incident,
                first,
                second,
            }
        }

        async fn incident(org: &str) -> String {
            let incident = alert_incidents::create(
                org,
                "P1",
                serde_json::json!({}),
                &KeyType::AlertId.to_string(),
                now_micros(),
                Some("Gateway errors".to_string()),
            )
            .await
            .unwrap();
            incident_events::init(org, &incident.id).await.unwrap();
            incident.id
        }

        async fn team(org: &str, name: &str) -> String {
            use infra::table::oncall_policies;

            let team = oncall_teams::create(org, name, "UTC", None).await.unwrap();
            oncall_policies::get_or_create(org, &team.id).await.unwrap();
            let rung = PriorityRung {
                priority: AlertPriority::P1,
                steps: vec![LadderStep::new(
                    MICROS_PER_MINUTE,
                    vec![EscalationTarget::WholeTeam],
                )],
                channels: vec![Channel::Email],
            };
            oncall_policies::update_rungs(org, &team.id, &[rung], None, None)
                .await
                .unwrap();
            team.id
        }

        async fn start_primary_page(&self) -> Option<Response> {
            escalation::start_for_incident(
                &self.org,
                &self.incident,
                "Gateway errors",
                AlertPriority::P1,
                Some(&self.first),
                &Default::default(),
            )
            .await
            .unwrap()
        }

        async fn assert_pages(&self, expected_actor: &str, a: TeamPage, b: TeamPage) {
            assert_eq!(a.paged_at, b.paged_at);
            assert!(a.state == PageState::Sent || b.state == PageState::Sent);
            let [first]: [Response; 1] =
                oncall_responses::list_for_incident(&self.org, &self.incident)
                    .await
                    .unwrap()
                    .try_into()
                    .unwrap();
            assert_eq!(first.team(), self.first);
            assert!(first.state.is_unresolved());
            for result in [&a, &b] {
                if result.state == PageState::Sent {
                    assert_eq!(result.response_id.as_deref(), Some(first.id.as_str()));
                }
            }
            let repeat = page(&self.org, &self.incident, &self.first, B)
                .await
                .unwrap();
            assert_eq!(repeat.state, PageState::Sent);
            assert_eq!(repeat.paged_at, a.paged_at);
            assert_eq!(repeat.response_id.as_deref(), Some(first.id.as_str()));

            let events = incident_events::get_rw(&self.org, &self.incident)
                .await
                .unwrap();
            let intents: Vec<_> = events
                .iter()
                .filter_map(|event| match &event.event_type {
                    IncidentEventType::TeamPaged { team_id, actor, .. } => Some((team_id, actor)),
                    _ => None,
                })
                .collect();
            assert_eq!(intents.len(), 1);
            assert_eq!(intents[0].0, &self.first);
            assert_eq!(intents[0].1, expected_actor);

            let second = page(&self.org, &self.incident, &self.second, A)
                .await
                .unwrap();
            assert_eq!(second.state, PageState::Sent);
            let records = oncall_responses::list_for_incident(&self.org, &self.incident)
                .await
                .unwrap();
            assert_eq!(records.len(), 2);
            assert!(records.iter().any(|record| record.id == first.id));
            let second_record = records
                .iter()
                .find(|record| record.team() == self.second)
                .unwrap();
            assert!(second_record.state.is_unresolved());
            assert_eq!(
                second.response_id.as_deref(),
                Some(second_record.id.as_str())
            );
            for response in &records {
                assert!(response.state.is_unresolved());
                infra::scheduler::get(&self.org, TriggerModule::OncallEscalation, &response.id)
                    .await
                    .unwrap();
            }
        }
    }

    async fn request(
        race: Barriers,
        fixture: Arc<Fixture>,
        actor: &'static str,
        after_lock: bool,
    ) -> TeamPage {
        race.run(async {
            if after_lock {
                race.wait(LOCK).await;
            }
            page(&fixture.org, &fixture.incident, &fixture.first, actor)
                .await
                .unwrap()
        })
        .await
    }

    #[tokio::test]
    async fn page_team_concurrent_requests_page_once() {
        if !initialize_meta_store().await {
            return;
        }
        with_oncall_enabled(race_orders()).await;
    }

    #[tokio::test]
    async fn system_page_resumes_a_committed_reservation_and_suppresses_a_second_key() {
        if !initialize_meta_store().await {
            return;
        }
        with_oncall_enabled(async {
            let fixture = Fixture::new().await;
            let org = &fixture.org;
            let id = &fixture.incident;
            let team = &fixture.first;
            let key = "workflow-run:0";
            let caller = PageCaller {
                actor: "system",
                may_page: true,
                reservation_key: Some(key),
                origin: None,
            };
            let (at, intent) = reserve(org, id, team, caller).await.unwrap();
            assert!(intent.is_some());

            let resumed = page_as_system(org, id, team, key).await.unwrap();
            assert_eq!(resumed.paged_at, at);
            assert!(resumed.response_id.is_some());
            for key in [key, "another-workflow-run:0"] {
                let replay = page_as_system(org, id, team, key).await.unwrap();
                assert_eq!(replay.response_id, resumed.response_id);
            }
            let claims =
                incident_events::completed_reopen_effects(org, id, "another-workflow-run:0")
                    .await
                    .unwrap();
            assert!(claims.contains(&ReopenEffect::TeamPage));
            assert_eq!(
                oncall_responses::list_for_incident(org, id)
                    .await
                    .unwrap()
                    .len(),
                1
            );
        })
        .await;
    }

    #[tokio::test]
    async fn system_page_stops_if_the_incident_becomes_a_case_after_reservation() {
        if !initialize_meta_store().await {
            return;
        }
        with_oncall_enabled(async {
            let fixture = Fixture::new().await;
            let org = &fixture.org;
            let id = &fixture.incident;
            let team = &fixture.first;
            let caller = PageCaller {
                actor: "system",
                may_page: true,
                reservation_key: Some("workflow-run:0"),
                origin: None,
            };
            let (_, intent) = reserve(org, id, team, caller).await.unwrap();
            let intent = intent.unwrap();
            alert_incidents::mark_security_case(org, id).await.unwrap();

            let page = send_reserved(&intent.incident, team, &intent.transition)
                .await
                .unwrap();
            assert!(page.is_none());
            assert!(matches!(
                page_as_system(org, id, team, "workflow-run:0").await,
                Err(DeclareError::Forbidden)
            ));
            assert!(
                oncall_responses::list_for_incident(org, id)
                    .await
                    .unwrap()
                    .is_empty()
            );
        })
        .await;
    }

    #[tokio::test]
    async fn ops_only_page_reservation_refuses_cases() {
        if !initialize_meta_store().await {
            return;
        }
        let fixture = Fixture::new().await;
        alert_incidents::mark_security_case(&fixture.org, &fixture.incident)
            .await
            .unwrap();
        let events = incident_events::get_rw(&fixture.org, &fixture.incident)
            .await
            .unwrap();
        let result = CaseFence {
            checked_case: false,
        }
        .run(reserve_page(
            &fixture.org,
            &fixture.incident,
            &fixture.first,
            A,
            true,
        ))
        .await;
        assert!(matches!(result, Err(DeclareError::Forbidden)));
        let after = incident_events::get_rw(&fixture.org, &fixture.incident)
            .await
            .unwrap();
        assert_eq!(
            serde_json::to_value(after).unwrap(),
            serde_json::to_value(events).unwrap()
        );
    }

    #[tokio::test]
    async fn s38_resync_repages_team_paged_once() {
        use sea_orm::{ConnectionTrait, DatabaseBackend};

        use crate::alerts::incidents::housekeeping::{recovery_resync, with_enabled};

        if !initialize_meta_store().await
            || get_orm_client_rw().await.get_database_backend() != DatabaseBackend::Postgres
        {
            return;
        }
        with_oncall_enabled(with_enabled(async {
            let fixture = Fixture::new().await;
            let (paged_at, intent) =
                reserve_page(&fixture.org, &fixture.incident, &fixture.first, A, true)
                    .await
                    .unwrap();
            assert!(intent.is_some());
            assert!(
                oncall_responses::open_for_incident_team(
                    &fixture.org,
                    &fixture.incident,
                    &fixture.first,
                )
                .await
                .unwrap()
                .is_none()
            );
            let race = Barriers::new();
            race.arm("s38.resync_before_page", 2);
            let (left, right) = race
                .run(async {
                    tokio::join!(
                        recovery_resync::run(&fixture.org, paged_at),
                        recovery_resync::run(&fixture.org, paged_at)
                    )
                })
                .await;
            left.unwrap();
            right.unwrap();
            race.assert_all_met();
            let pages = oncall_responses::list_for_incident(&fixture.org, &fixture.incident)
                .await
                .unwrap();
            assert_eq!(pages.len(), 1);
            assert_eq!(pages[0].team(), fixture.first);
        }))
        .await;
    }

    #[tokio::test]
    async fn s38_resync_does_not_repage_after_original_help_page_closes() {
        use sea_orm::{ConnectionTrait, DatabaseBackend};

        use crate::alerts::incidents::housekeeping::{recovery_resync, with_enabled};

        if !initialize_meta_store().await
            || get_orm_client_rw().await.get_database_backend() != DatabaseBackend::Postgres
        {
            return;
        }
        with_oncall_enabled(with_enabled(async {
            let fixture = Fixture::new().await;
            let (paged_at, intent) =
                reserve_page(&fixture.org, &fixture.incident, &fixture.first, A, true)
                    .await
                    .unwrap();
            assert!(intent.is_some());

            let race = Barriers::new();
            race.arm("s38.resync_before_page", 2).arm(OPEN_LOCK, 2);
            let second = race.run(recovery_resync::run(&fixture.org, paged_at));
            let first_and_close = async {
                race.wait("s38.resync_before_page").await;
                recovery_resync::run(&fixture.org, paged_at).await.unwrap();
                let page = oncall_responses::open_for_incident_team(
                    &fixture.org,
                    &fixture.incident,
                    &fixture.first,
                )
                .await
                .unwrap()
                .unwrap();
                oncall_responses::resolve(&fixture.org, &page.id, None, None)
                    .await
                    .unwrap()
                    .unwrap();
                race.wait(OPEN_LOCK).await;
            };
            let (result, ()) = tokio::join!(second, first_and_close);
            result.unwrap();
            race.assert_all_met();
            let incident = alert_incidents::get(&fixture.org, &fixture.incident)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(incident.status, "open");
            let pages = oncall_responses::list_for_incident(&fixture.org, &fixture.incident)
                .await
                .unwrap();
            assert_eq!(pages.len(), 1);
            assert!(pages[0].closed_at.is_some());
        }))
        .await;
    }

    #[tokio::test]
    async fn page_team_requires_a_responder_page_held_by_this_incident() {
        if !initialize_meta_store().await {
            return;
        }
        with_oncall_enabled(async {
            let fixture = Fixture::new().await;
            let other = Fixture::incident(&fixture.org).await;
            let alert = config::ider::generate();
            let now = now_micros();
            attach_firing(&fixture.org, &other, &alert, now).await;
            attach_firing(
                &fixture.org,
                &fixture.incident,
                &alert,
                now + MICROS_PER_MINUTE,
            )
            .await;
            let page = escalation::start_with(
                &fixture.org,
                &SubjectRef::new(SubjectType::Alert, &alert, 1),
                Some(&fixture.first),
                AlertPriority::P1,
                "Shared firing",
                None,
            )
            .await
            .unwrap();
            oncall_responses::attach_incident(&fixture.org, &page.id, &other)
                .await
                .unwrap()
                .unwrap();
            assert!(is_paged_responder(&fixture.org, &other, A).await.unwrap());
            assert!(
                !is_paged_responder(&fixture.org, &fixture.incident, A)
                    .await
                    .unwrap()
            );
        })
        .await;
    }

    #[tokio::test]
    async fn page_team_reuses_blast_radius_page_held_through_its_origin() {
        if !initialize_meta_store().await {
            return;
        }
        with_oncall_enabled(async {
            let fixture = Fixture::new().await;
            let owner = fixture.start_primary_page().await.unwrap();
            let subject = SubjectRef::new(
                SubjectType::Incident,
                format!("{}:impacted:{}", fixture.incident, fixture.second),
                owner.subject.firing,
            );
            let (impacted, created) = oncall_responses::open_or_get(
                &fixture.org,
                &subject,
                Some(&fixture.second),
                AlertPriority::P1.to_i32(),
                Some("Impact on storage"),
                ResponderRole::Impacted,
                Some(&owner.id),
            )
            .await
            .unwrap();
            assert!(created);
            assert!(impacted.incident_id.is_none());
            assert_eq!(
                impacted.origin_response_id.as_deref(),
                Some(owner.id.as_str())
            );
            let result = page(&fixture.org, &fixture.incident, &fixture.second, A)
                .await
                .unwrap();
            assert_eq!(result.state, PageState::Sent);
            assert_eq!(result.response_id.as_deref(), Some(impacted.id.as_str()));
            assert_eq!(
                oncall_responses::open_pages_held_by_incident(&fixture.org, &fixture.incident)
                    .await
                    .unwrap()
                    .len(),
                2
            );
        })
        .await;
    }

    #[tokio::test]
    async fn page_team_and_normal_routing_share_the_same_team_open_lock() {
        if !initialize_meta_store().await {
            return;
        }
        with_oncall_enabled(assert_cross_subject_open_dedup()).await;
    }

    #[tokio::test]
    async fn page_team_winner_is_the_origin_for_live_blast_radius_pages() {
        if !initialize_meta_store().await {
            return;
        }
        with_oncall_enabled(async {
            let fixture = Fixture::new().await;
            for (service, team) in [("gateway", &fixture.first), ("checkout", &fixture.second)] {
                infra::table::oncall_ownership::create(
                    &fixture.org,
                    team,
                    std::collections::HashMap::from([("service".to_owned(), service.to_owned())]),
                )
                .await
                .unwrap();
            }
            let help = page(&fixture.org, &fixture.incident, &fixture.first, A)
                .await
                .unwrap();
            let origin = fixture.start_primary_page().await.unwrap();
            assert_eq!(help.response_id.as_deref(), Some(origin.id.as_str()));
            let impacted = ["gateway".to_owned(), "checkout".to_owned()];
            let [downstream]: [Response; 1] =
                escalation::page_impacted(&fixture.org, &origin, &impacted, now_micros())
                    .await
                    .unwrap()
                    .try_into()
                    .unwrap();
            assert_eq!(downstream.team(), fixture.second);
            assert_eq!(
                downstream.origin_response_id.as_deref(),
                Some(origin.id.as_str())
            );
            assert_eq!(downstream.responder_role, ResponderRole::Impacted);
            assert!(downstream.subject.help_page_incident().is_none());

            let retry = fixture.start_primary_page().await.unwrap();
            assert_eq!(retry.id, origin.id);
            assert!(
                escalation::page_impacted(&fixture.org, &retry, &impacted, now_micros())
                    .await
                    .unwrap()
                    .is_empty()
            );
            assert_eq!(
                oncall_responses::open_pages_held_by_incident(&fixture.org, &fixture.incident)
                    .await
                    .unwrap()
                    .len(),
                2
            );
        })
        .await;
    }

    #[tokio::test]
    async fn page_team_winner_fences_delayed_live_fanout_after_reopen() {
        if !initialize_meta_store().await {
            return;
        }
        with_oncall_enabled(async {
            let fixture = Fixture::new().await;
            let org = &fixture.org;
            let id = &fixture.incident;
            let service = "checkout".to_owned();
            infra::table::oncall_ownership::create(
                org,
                &fixture.second,
                std::collections::HashMap::from([("service".to_owned(), service.clone())]),
            )
            .await
            .unwrap();
            let help = page(org, id, &fixture.first, A).await.unwrap();
            let episode = alert_incidents::get_rw(org, id).await.unwrap().unwrap();

            let error = oncall_responses::with_declared_incident_episode(
                org,
                id,
                episode.reopen_count,
                async {
                    let origin = fixture.start_primary_page().await.unwrap();
                    assert_eq!(help.response_id.as_deref(), Some(origin.id.as_str()));
                    alert_incidents::update_status(org, id, "resolved")
                        .await
                        .unwrap();
                    let reopened = alert_incidents::update_status(org, id, "open")
                        .await
                        .unwrap();
                    assert_eq!(reopened.reopen_count, episode.reopen_count + 1);
                    escalation::page_impacted(org, &origin, &[service], now_micros())
                        .await
                        .unwrap_err()
                },
            )
            .await;
            assert!(
                error.chain().any(|cause| {
                    cause.is::<oncall_responses::DeclaredIncidentEpisodeChanged>()
                })
            );
            assert!(
                oncall_responses::list_impacted(org, help.response_id.as_deref().unwrap())
                    .await
                    .unwrap()
                    .is_empty()
            );
        })
        .await;
    }

    #[tokio::test]
    async fn page_team_resolve_leaves_the_incident_and_sibling_page_open() {
        use alert_incidents::{OwnershipRequest, OwnershipResult};
        use config::meta::oncall::ResponseState;

        if !initialize_meta_store().await {
            return;
        }
        with_oncall_enabled(async {
            let fixture = Fixture::new().await;
            attach_firing(
                &fixture.org,
                &fixture.incident,
                &config::ider::generate(),
                now_micros(),
            )
            .await;
            let OwnershipResult::Committed(before, _) = alert_incidents::take_ownership(
                &fixture.org,
                &fixture.incident,
                &OwnershipRequest {
                    caller: A,
                    take_over_of: None,
                    assign_self: true,
                    ops_only: true,
                    expected_holder: None,
                    expected_lead: None,
                },
            )
            .await
            .unwrap() else {
                panic!("take ownership must commit")
            };
            let help = page(&fixture.org, &fixture.incident, &fixture.first, A)
                .await
                .unwrap()
                .response_id
                .unwrap();
            let sibling = page(&fixture.org, &fixture.incident, &fixture.second, A)
                .await
                .unwrap()
                .response_id
                .unwrap();
            oncall_responses::acknowledge(&fixture.org, &help, A)
                .await
                .unwrap()
                .unwrap();

            let closed = escalation::resolve(&fixture.org, &help, A, None, None)
                .await
                .unwrap();
            assert_eq!(closed.state, ResponseState::Resolved);
            let after = alert_incidents::get_rw(&fixture.org, &fixture.incident)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(after.status, "acknowledged");
            assert_eq!(after.acknowledged_by, before.acknowledged_by);
            assert_eq!(after.assigned_to, before.assigned_to);
            let still_open = oncall_responses::get(&fixture.org, &sibling)
                .await
                .unwrap()
                .unwrap();
            assert!(still_open.state.is_escalating());
            infra::scheduler::get(&fixture.org, TriggerModule::OncallEscalation, &sibling)
                .await
                .unwrap();
        })
        .await;
    }

    #[tokio::test]
    async fn resolution_records_incident_cause_without_copying_it_to_team_pages() {
        use config::meta::{
            alerts::incident_fields::{CustomerImpact, ResolutionDetails},
            oncall::{ResponseState, response::ResolutionCause},
        };

        if !initialize_meta_store().await {
            return;
        }
        with_oncall_enabled(async {
            let fixture = Fixture::new().await;
            for team in [&fixture.first, &fixture.second] {
                let page = page(&fixture.org, &fixture.incident, team, A)
                    .await
                    .unwrap();
                assert_eq!(page.state, PageState::Sent);
            }
            let note = "The dependency exhausted its connections";
            crate::alerts::incidents::resolve_with_details(
                &fixture.org,
                &fixture.incident,
                A,
                &ResolutionDetails {
                    resolution_cause: Some(ResolutionCause::DependencyFailure),
                    resolution_note: Some(note.to_owned()),
                    customer_impact: Some(CustomerImpact::Confirmed),
                    ..Default::default()
                },
                false,
            )
            .await
            .unwrap();
            let events = incident_events::get_rw(&fixture.org, &fixture.incident)
                .await
                .unwrap();
            assert!(events.iter().any(|event| matches!(
                &event.event_type,
                IncidentEventType::ResolutionRecorded { details, .. }
                    if details.resolution_cause == Some(ResolutionCause::DependencyFailure)
                       && details.resolution_note.as_deref() == Some(note)
            )));
            let records = oncall_responses::list_for_incident(&fixture.org, &fixture.incident)
                .await
                .unwrap();
            assert_eq!(records.len(), 2);
            for record in records {
                assert_eq!(record.state, ResponseState::Resolved);
                assert_eq!(record.cause, None);
                assert_ne!(record.cause_note.as_deref(), Some(note));
            }
        })
        .await;
    }

    async fn race_orders() {
        if get_orm_client_rw().await.get_database_backend() == DatabaseBackend::Postgres {
            for order in [Order::AThenB, Order::BThenA] {
                let fixture = Arc::new(Fixture::new().await);
                let race = Barriers::new();
                race.arm(LOCK, 2);
                let a = request(race.clone(), fixture.clone(), A, order == Order::BThenA);
                let b = request(race.clone(), fixture.clone(), B, order == Order::AThenB);
                let (a, b) = tokio::join!(a, b);
                race.assert_all_met();
                let actor = if order == Order::AThenB { A } else { B };
                fixture.assert_pages(actor, a, b).await;
            }
            return;
        }
        let runs = in_both_orders(|_| async {
            let fixture = Arc::new(Fixture::new().await);
            let race = Barriers::new();
            race.arm(LOCK, 1);
            let a = request(race.clone(), fixture.clone(), A, false);
            let b = request(race.clone(), fixture.clone(), B, false);
            (async move { (fixture, race, a.await) }, b)
        })
        .await;
        for run in runs {
            let (fixture, race, a) = run.a;
            race.assert_all_met();
            let actor = if run.order == Order::AThenB { A } else { B };
            fixture.assert_pages(actor, a, run.b).await;
        }
    }

    async fn attach_firing(org: &str, incident: &str, alert: &str, at: i64) {
        alert_incidents::add_firing_once(
            org,
            incident,
            &alert_incidents::FirstAlert {
                alert_id: alert,
                alert_name: "Gateway errors",
                alert_kind: "internal",
                correlation_reason: "service",
                labels: None,
                severity: None,
            },
            at,
        )
        .await
        .unwrap();
    }

    async fn assert_cross_subject_open_dedup() {
        if get_orm_client_rw().await.get_database_backend() == DatabaseBackend::Postgres {
            let fixture = Fixture::new().await;
            let race = Barriers::new();
            race.arm(OPEN_LOCK, 2);
            let (help, primary) = tokio::join!(
                race.run(page(&fixture.org, &fixture.incident, &fixture.first, A)),
                race.run(fixture.start_primary_page()),
            );
            race.assert_all_met();
            assert_one_team_page(&fixture, help.unwrap(), primary).await;
            return;
        }
        let runs = in_both_orders(|_| async {
            let fixture = Arc::new(Fixture::new().await);
            let other = fixture.clone();
            (
                async move {
                    let help = page(&fixture.org, &fixture.incident, &fixture.first, A)
                        .await
                        .unwrap();
                    (fixture, help)
                },
                async move { other.start_primary_page().await },
            )
        })
        .await;
        for run in runs {
            let (fixture, help) = run.a;
            assert_one_team_page(&fixture, help, run.b).await;
        }
    }

    async fn assert_one_team_page(fixture: &Fixture, help: TeamPage, primary: Option<Response>) {
        let [stored]: [Response; 1] =
            oncall_responses::list_for_incident(&fixture.org, &fixture.incident)
                .await
                .unwrap()
                .try_into()
                .unwrap();
        assert_eq!(help.state, PageState::Sent);
        assert_eq!(help.response_id.as_deref(), Some(stored.id.as_str()));
        assert_eq!(primary.unwrap().id, stored.id);
        infra::scheduler::get(&fixture.org, TriggerModule::OncallEscalation, &stored.id)
            .await
            .unwrap();
    }
}
