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

use config::{
    meta::alerts::incidents::{ContextTarget, LinkKind, LinkState},
    utils::time::now_micros,
};
use infra::{
    db::get_orm_client_rw,
    table::{
        entity::{alert_incidents::Model as Incident, incident_links::Model as Link},
        incident_contexts, incident_links,
    },
};
use sea_orm::TransactionTrait;

pub(super) async fn suggest(incident: &Incident, possible: Option<&str>) {
    if incident.security_case {
        return;
    }
    if let Err(error) = suggest_links(incident, possible).await {
        log::warn!(
            "[incidents] could not suggest duplicates for {}/{}: {error}",
            incident.org_id,
            incident.id
        );
    }
}

async fn suggest_links(incident: &Incident, possible: Option<&str>) -> anyhow::Result<()> {
    let txn = get_orm_client_rw().await.begin().await?;
    let incidents = incident_links::lock_duplicate_incidents(&txn, incident, possible).await?;
    let Some(incident) = incidents.iter().find(|row| row.id == incident.id) else {
        return Ok(());
    };
    if incidents.len() == 1 {
        return Ok(());
    }

    let ids = incidents
        .iter()
        .map(|row| row.id.as_str())
        .collect::<Vec<_>>();
    let mut fingerprints: HashMap<String, HashSet<(Vec<String>, String)>> = HashMap::new();
    for row in incident_contexts::fingerprint_targets(&txn, &incident.org_id, &ids).await? {
        let target: ContextTarget = serde_json::from_str(&row.target)?;
        if let Some(fingerprint) = target.fingerprint
            && !target.streams.is_empty()
        {
            let mut streams = target.streams;
            streams.sort_unstable();
            streams.dedup();
            fingerprints
                .entry(row.incident_id)
                .or_default()
                .insert((streams, fingerprint));
        }
    }

    let service = service_of(incident);
    let opening_fingerprints = fingerprints.get(&incident.id);
    let now = now_micros();
    let mut links = Vec::new();
    for candidate in incidents.iter().filter(|row| row.id != incident.id) {
        let same_service = service.is_some() && service == service_of(candidate);
        let same_fingerprint = opening_fingerprints
            .zip(fingerprints.get(&candidate.id))
            .is_some_and(|(left, right)| !left.is_disjoint(right));
        let reasons = match (same_service, same_fingerprint) {
            (true, _) => r#"["same_service"]"#,
            (false, true) => r#"["same_stream_fingerprint"]"#,
            (false, false) => continue,
        };
        let (newer, older) = incident_links::canonical_pair(incident, candidate);
        links.push(Link {
            id: config::ider::generate(),
            org_id: incident.org_id.clone(),
            incident_id: newer.id.clone(),
            related_incident_id: older.id.clone(),
            kind: LinkKind::Duplicate.as_str().to_owned(),
            score: None,
            reasons: reasons.to_owned(),
            merge_record: None,
            source: "auto".to_owned(),
            state: LinkState::Suggested.as_str().to_owned(),
            created_by: "system".to_owned(),
            created_at: now,
            updated_at: now,
            deleted_at: None,
        });
    }
    incident_links::insert_suggested_in(&txn, links).await?;
    txn.commit().await?;
    Ok(())
}

fn service_of(incident: &Incident) -> Option<String> {
    incident
        .group_values
        .get(config::meta::oncall::SERVICE_DIMENSION)
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && !value.eq_ignore_ascii_case("unknown"))
        .map(str::to_lowercase)
}
