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

use config::meta::alerts::{
    incident_chat::{Facts, RecoveryFacts, StatusPageFacts, TheoryFacts},
    recovery::transitions::Phase,
};
use infra::table::{
    entity::{alert_incidents::Model as Incident, oncall_teams},
    incident_recovery_checks, incident_status_posts, rca_runs,
};
use sea_orm::{ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QuerySelect};

use super::incident_page_url;

pub(super) async fn build(
    conn: &impl ConnectionTrait,
    incident: &Incident,
) -> anyhow::Result<Facts> {
    let link = incident_link(incident);
    if incident.security_case {
        return Ok(Facts {
            restricted: true,
            link,
            ..Facts::default()
        });
    }

    let phase = incident_recovery_checks::phase(incident);
    Ok(Facts {
        incident_id: incident.id.clone(),
        number: incident.number,
        title: incident.title.as_deref().unwrap_or(&incident.id).to_owned(),
        severity: incident.severity.parse().map_err(anyhow::Error::msg)?,
        phase,
        status_line: status_line(incident, phase).to_owned(),
        impact_headline: incident.impact_headline.clone(),
        owner: incident.assigned_to.clone(),
        comms_owner: incident.comms_owner.clone(),
        owner_team: team_name(conn, incident).await?,
        recovery: recovery(conn, incident).await?,
        status_page: incident_status_posts::list(conn, &incident.org_id, &incident.id)
            .await?
            .into_iter()
            .next()
            .map(|post| StatusPageFacts { state: post.state }),
        theory: theory(conn, incident).await?,
        autoresolve_line: None,
        link,
        restricted: false,
    })
}

pub(super) fn incident_link(incident: &Incident) -> String {
    let cfg = config::get_config();
    incident_page_url(
        &cfg.common.web_url,
        &cfg.common.base_uri,
        &incident.org_id,
        &incident.id,
    )
}

fn status_line(incident: &Incident, phase: Phase) -> &'static str {
    match phase {
        Phase::MergedAway => "Merged",
        Phase::Resolved => "Resolved",
        Phase::Mitigated => "Mitigated",
        Phase::Open if incident.not_recovering_at.is_some() => "Not recovering",
        Phase::Open if incident.fix_applied_at.is_some() => "Fix applied",
        Phase::Open if incident.status == "acknowledged" => "Acknowledged",
        Phase::Open => "Open",
    }
}

async fn team_name(
    conn: &impl ConnectionTrait,
    incident: &Incident,
) -> Result<Option<String>, sea_orm::DbErr> {
    let Some(team) = &incident.owner_team_id else {
        return Ok(None);
    };
    oncall_teams::Entity::find_by_id(team)
        .filter(oncall_teams::Column::OrgId.eq(&incident.org_id))
        .select_only()
        .column(oncall_teams::Column::Name)
        .into_tuple::<String>()
        .one(conn)
        .await
}

async fn recovery(
    conn: &impl ConnectionTrait,
    incident: &Incident,
) -> Result<Option<RecoveryFacts>, sea_orm::DbErr> {
    let Some(attempt) = &incident.fix_attempt_id else {
        return Ok(None);
    };
    let check = incident_recovery_checks::list(conn, &incident.org_id, &incident.id)
        .await?
        .into_iter()
        .filter(|check| check.attempt_id == *attempt)
        .max_by_key(|check| (check.last_checked_at, check.updated_at));
    Ok(check.map(|check| RecoveryFacts {
        state: check.state,
        due_at: incident.recovery_due_at,
        value_now: check.last_value,
    }))
}

async fn theory(
    conn: &impl ConnectionTrait,
    incident: &Incident,
) -> Result<Option<TheoryFacts>, sea_orm::DbErr> {
    let Some(line) = incident.cause_line.clone() else {
        return Ok(None);
    };
    let band = rca_runs::newest_completed_for_incident_with(conn, &incident.org_id, &incident.id)
        .await?
        .and_then(|run| run.confidence);
    Ok(Some(TheoryFacts { line, band }))
}
