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

use common::meta::incidents_v2::incidents_v2_enabled;
use config::{
    meta::{
        alerts::{
            housekeeping::HousekeepingKind,
            incident_fields::group_fingerprint,
            incidents::{
                IncidentEventType, IncidentTopology, LinkKind, LinkState, affected_services,
            },
            similarity::{
                FINGERPRINT_BACKFILL_COMPLETED_KEY, Scored, SimilarityFeatures, reviewed_cause,
                score, top5,
            },
        },
        triggers::{Trigger, TriggerModule, TriggerStatus},
    },
    utils::time::now_micros,
};
#[cfg(any(test, feature = "enterprise"))]
use infra::table::organizations;
use infra::{
    db::get_orm_client_rw,
    scheduler,
    table::{
        alert_incidents,
        entity::{alert_incidents::Model as Incident, incident_links::Model as Link},
        incident_events, incident_links, kv_store,
    },
};
use sea_orm::{ConnectionTrait, DatabaseTransaction, TransactionTrait};
use serde::Deserialize;

const MODULE: TriggerModule = TriggerModule::IncidentHousekeeping;
const SIMILARITY_DEBOUNCE_US: i64 = 60 * 1_000_000;
const BACKFILL_COMPLETED_VALUE: &[u8] = b"openobserve:incident-fingerprint-backfill:completed:v1";
const DAY_US: i64 = 24 * 60 * 60 * 1_000_000;
const CANDIDATE_WINDOW_US: i64 = 90 * DAY_US;
const BACKFILL_WINDOW_US: i64 = 365 * DAY_US;
const CANDIDATE_LIMIT: u64 = 200;
const BACKFILL_PAGE_SIZE: u64 = 500;

pub(crate) async fn enqueue_similarity(org: &str, id: &str) {
    if !incidents_v2_enabled() {
        return;
    }
    if let Err(error) = arm_similarity(org, id).await {
        log::warn!("[INCIDENT HOUSEKEEPING] Could not arm similarity for {org}/{id}: {error:#}");
    }
}

pub(crate) async fn enqueue_for_cause_review_in(
    txn: &DatabaseTransaction,
    reviewed: &Incident,
) -> anyhow::Result<()> {
    if !incidents_v2_enabled() {
        return Ok(());
    }
    let org = &reviewed.org_id;
    let sources = incident_links::similarity_sources_for(txn, org, &reviewed.id).await?;
    let ids: Vec<_> = sources.iter().map(String::as_str).collect();
    let mut eligible: Vec<_> = alert_incidents::get_many_with(txn, org, &ids)
        .await?
        .into_iter()
        .filter(alert_incidents::is_similarity_eligible)
        .map(|source| source.id)
        .collect();
    if alert_incidents::is_similarity_eligible(reviewed) {
        eligible.push(reviewed.id.clone());
    }
    if eligible.is_empty() {
        return Ok(());
    }
    push_backfill(txn, org).await?;
    eligible.sort_unstable();
    eligible.dedup();
    for id in eligible {
        arm_job(txn, org, &id).await?;
    }
    Ok(())
}

#[cfg(any(test, feature = "enterprise"))]
pub(crate) async fn seed_backfills() -> anyhow::Result<()> {
    if !incidents_v2_enabled() {
        return Ok(());
    }
    let mut failure = None;
    for org in organizations::list_ids_by_status("active").await? {
        if let Err(error) = push_backfill(get_orm_client_rw().await, &org).await {
            failure = Some(error.context(format!("could not seed org {org}")));
        }
    }
    failure.map_or(Ok(()), Err)
}

pub(super) async fn handle_similarity(claim: &Trigger, id: &str) -> anyhow::Result<()> {
    let mut finished = claim.clone();
    // A first refresh during backfill would miss legacy incidents that still lack a fingerprint.
    if scheduler::is_pending_with(
        get_orm_client_rw().await,
        &claim.org,
        MODULE,
        &HousekeepingKind::FingerprintBackfill(claim.org.clone()).key(),
    )
    .await?
    {
        finished.status = TriggerStatus::Waiting;
        finished.next_run_at = now_micros() + SIMILARITY_DEBOUNCE_US;
    } else {
        run(&claim.org, id).await?;
        finished.status = TriggerStatus::Completed;
    }
    finish(finished).await
}

pub(super) async fn handle_backfill(claim: &Trigger, org: &str) -> anyhow::Result<()> {
    anyhow::ensure!(
        org == claim.org,
        "Invalid fingerprint backfill key: {}",
        claim.module_key
    );
    let mut finished = claim.clone();
    finished.next_run_at = now_micros();
    if !backfill_completed(get_orm_client_rw().await, org).await? {
        let after = (!claim.data.is_empty()).then_some(claim.data.as_str());
        let cursor = backfill(org, after).await?;
        if !incidents_v2_enabled() {
            scheduler::delete_claim_in_transaction(
                get_orm_client_rw().await,
                claim.id,
                claim.claim_epoch,
            )
            .await?;
            return Ok(());
        }
        if let Some(cursor) = cursor {
            finished.status = TriggerStatus::Waiting;
            finished.data = cursor;
            return finish(finished).await;
        }
        kv_store::set(
            org,
            FINGERPRINT_BACKFILL_COMPLETED_KEY,
            BACKFILL_COMPLETED_VALUE,
        )
        .await?;
    }
    finished.status = TriggerStatus::Completed;
    finished.data.clear();
    finish(finished).await
}

pub(super) async fn run(org: &str, id: &str) -> anyhow::Result<()> {
    infra::race_point!("incidents.similarity.before_refresh");
    while incidents_v2_enabled() {
        if refresh(org, id).await? {
            break;
        }
    }
    Ok(())
}

pub(super) async fn backfill(org: &str, after: Option<&str>) -> anyhow::Result<Option<String>> {
    if !incidents_v2_enabled() {
        return Ok(None);
    }
    let txn = get_orm_client_rw().await.begin().await?;
    let since = now_micros() - BACKFILL_WINDOW_US;
    let mut page =
        alert_incidents::fingerprint_backfill_page(&txn, org, since, after, BACKFILL_PAGE_SIZE)
            .await?;
    // The cursor follows the page query's order, which can differ from the bytewise lock order.
    let cursor = page.last().map(|(id, _)| id.clone());
    page.sort_unstable_by(|(a, _), (b, _)| a.cmp(b));
    for (id, values) in &page {
        if let Some(fingerprint) = group_fingerprint(values) {
            alert_incidents::set_missing_fingerprint(&txn, org, id, fingerprint).await?;
        }
    }
    txn.commit().await?;
    Ok(cursor)
}

async fn refresh(org: &str, id: &str) -> anyhow::Result<bool> {
    let txn = get_orm_client_rw().await.begin().await?;
    let Some(seen) = alert_incidents::get_with(&txn, org, id)
        .await?
        .filter(alert_incidents::is_similarity_eligible)
    else {
        txn.rollback().await?;
        return Ok(true);
    };
    let now = now_micros();
    let since = now - CANDIDATE_WINDOW_US;
    let candidates =
        alert_incidents::similarity_candidates(&txn, &seen, since, CANDIDATE_LIMIT).await?;
    infra::race_point!("incidents.similarity.candidates_selected");
    infra::race_point!("incidents.similarity.before_candidate_lock");
    let ids = std::iter::once(id)
        .chain(candidates.iter().map(|row| row.id.as_str()))
        .collect::<Vec<_>>();
    let mut locked = alert_incidents::lock_similarity_incidents(&txn, org, &ids)
        .await?
        .into_iter()
        .filter(alert_incidents::is_similarity_eligible)
        .map(|row| (row.id.clone(), row))
        .collect::<HashMap<_, _>>();
    let Some(source) = locked.remove(id) else {
        txn.rollback().await?;
        return Ok(true);
    };
    // A changed query can need rows before our first lock in incident ID order.
    if source.owner_team_id != seen.owner_team_id
        || source.group_fingerprint != seen.group_fingerprint
        || chronology(&source) != chronology(&seen)
    {
        txn.rollback().await?;
        return Ok(false);
    }
    let mut candidates: Vec<_> = candidates
        .into_iter()
        .filter_map(|row| locked.remove(&row.id))
        .filter(|row| still_candidate(&source, row, since))
        .collect();
    candidates.sort_unstable_by(|a, b| chronology(b).cmp(&chronology(a)));
    let ids = std::iter::once(source.id.as_str())
        .chain(candidates.iter().map(|row| row.id.as_str()))
        .collect();
    let mut alert_ids = alert_incidents::similarity_alert_ids(&txn, ids).await?;
    let source_features = features(&source, alert_ids.remove(id).unwrap_or_default());
    let candidate_features = candidates
        .iter()
        .map(|row| features(row, alert_ids.remove(&row.id).unwrap_or_default()))
        .collect::<Vec<_>>();
    let mut links = top5(&source_features, &candidate_features)
        .into_iter()
        .map(|(other, scored)| link(&source, other, LinkKind::Similar, scored, now))
        .collect::<serde_json::Result<Vec<_>>>()?;
    links.extend(
        recurrence_links(
            &txn,
            &source,
            &source_features,
            candidates.iter().zip(&candidate_features),
            now,
        )
        .await?,
    );
    refresh_decided_links(&txn, &source, &source_features, &candidate_features, &links).await?;
    incident_links::refresh_similarity_in(&txn, org, id, links, now).await?;
    txn.commit().await?;
    Ok(true)
}

async fn refresh_decided_links(
    txn: &DatabaseTransaction,
    source: &Incident,
    features: &SimilarityFeatures,
    candidates: &[SimilarityFeatures],
    links: &[Link],
) -> anyhow::Result<()> {
    let refreshed: HashSet<_> = links
        .iter()
        .map(|link| (link.kind.as_str(), link.related_incident_id.as_str()))
        .collect();
    let candidates: HashMap<_, _> = candidates
        .iter()
        .map(|row| (row.incident_id.as_str(), row))
        .collect();
    for mut row in incident_links::decided_similarity_for(txn, &source.org_id, &source.id).await? {
        if refreshed.contains(&(row.kind.as_str(), row.related_incident_id.as_str())) {
            continue;
        }
        let scored = if row.kind == LinkKind::Similar.as_str() {
            candidates
                .get(row.related_incident_id.as_str())
                .and_then(|other| score(features, other))
        } else {
            None
        };
        let score = scored.as_ref().map(|scored| scored.score);
        let reasons =
            serde_json::to_string(&scored.map(|scored| scored.reasons).unwrap_or_default())?;
        if row.score == score && row.reasons == reasons {
            continue;
        }
        row.score = score;
        row.reasons = reasons;
        row.updated_at = now_micros();
        incident_links::update_similarity_score_in(txn, row).await?;
    }
    Ok(())
}

async fn arm_similarity(org: &str, id: &str) -> anyhow::Result<()> {
    if !alert_incidents::get_rw(org, id)
        .await?
        .as_ref()
        .is_some_and(alert_incidents::is_similarity_eligible)
    {
        return Ok(());
    }
    let conn = get_orm_client_rw().await;
    if let Err(error) = push_backfill(conn, org).await {
        log::warn!(
            "[INCIDENT HOUSEKEEPING] Could not arm fingerprint backfill for {org}: {error:#}"
        );
    }
    if incidents_v2_enabled() {
        arm_job(conn, org, id).await?;
    }
    Ok(())
}

async fn arm_job(conn: &impl ConnectionTrait, org: &str, id: &str) -> anyhow::Result<()> {
    let job = trigger(org, HousekeepingKind::Similarity(id.to_owned()).key());
    scheduler::arm_debounced_with(conn, &job, SIMILARITY_DEBOUNCE_US).await?;
    Ok(())
}

async fn push_backfill(conn: &impl ConnectionTrait, org: &str) -> anyhow::Result<()> {
    if incidents_v2_enabled() && !backfill_completed(conn, org).await? {
        let job = trigger(
            org,
            HousekeepingKind::FingerprintBackfill(org.to_owned()).key(),
        );
        scheduler::push_if_missing_with(conn, &job).await?;
    }
    Ok(())
}

async fn backfill_completed(conn: &impl ConnectionTrait, org: &str) -> anyhow::Result<bool> {
    Ok(
        kv_store::get_in(conn, org, FINGERPRINT_BACKFILL_COMPLETED_KEY)
            .await?
            .is_some_and(|row| row.value.as_slice() == BACKFILL_COMPLETED_VALUE),
    )
}

fn trigger(org: &str, module_key: String) -> Trigger {
    Trigger {
        org: org.to_owned(),
        module: MODULE,
        module_key,
        next_run_at: now_micros(),
        ..Default::default()
    }
}

async fn finish(mut finished: Trigger) -> anyhow::Result<()> {
    let now = now_micros();
    finished.end_time = Some(now);
    finished.retries = 0;
    scheduler::complete_claim(finished).await?;
    Ok(())
}

fn features(row: &Incident, alert_ids: HashSet<String>) -> SimilarityFeatures {
    let topology = row.topology_context.as_ref().and_then(|value| {
        match IncidentTopology::deserialize(value) {
            Ok(topology) => Some(topology),
            Err(error) => {
                log::warn!(
                    "[INCIDENT SIMILARITY] Invalid topology for {}: {error}",
                    row.id
                );
                None
            }
        }
    });
    SimilarityFeatures {
        incident_id: row.id.clone(),
        first_alert_at: row.first_alert_at,
        fingerprint: row.group_fingerprint.clone(),
        services: affected_services(&row.group_values, topology.as_ref())
            .into_iter()
            .collect(),
        alert_ids,
        reviewed_cause: reviewed_cause(row.cause_reviewed_at, row.resolution_cause.as_deref()),
    }
}

fn still_candidate(source: &Incident, row: &Incident, since: i64) -> bool {
    row.first_alert_at >= since
        && chronology(row) < chronology(source)
        && ((source.group_fingerprint.is_some()
            && row.group_fingerprint == source.group_fingerprint)
            || (source.owner_team_id.is_some() && row.owner_team_id == source.owner_team_id))
}

fn chronology(row: &Incident) -> (i64, i64, &str) {
    (row.first_alert_at, row.created_at, &row.id)
}

async fn recurrence_links<'a>(
    txn: &DatabaseTransaction,
    source: &Incident,
    source_features: &SimilarityFeatures,
    candidates: impl Iterator<Item = (&'a Incident, &'a SimilarityFeatures)>,
    now: i64,
) -> anyhow::Result<Vec<Link>> {
    let mut links = Vec::new();
    for (candidate, other) in candidates {
        if source.group_fingerprint.is_some()
            && source.group_fingerprint == candidate.group_fingerprint
            && resolved_before(txn, candidate, source.first_alert_at).await?
            && let Some(scored) = score(source_features, other)
        {
            links.push(link(source, other, LinkKind::Recurrence, scored, now)?);
        }
    }
    Ok(links)
}

async fn resolved_before(
    txn: &DatabaseTransaction,
    candidate: &Incident,
    opened_at: i64,
) -> anyhow::Result<bool> {
    if candidate.resolved_at.is_some_and(|at| at < opened_at) {
        return Ok(true);
    }
    if candidate.reopen_count == 0 {
        return Ok(false);
    }
    let events = incident_events::get_with(txn, &candidate.org_id, &candidate.id).await?;
    Ok(events.into_iter().any(|event| {
        event.timestamp < opened_at
            && matches!(event.event_type, IncidentEventType::Resolved { .. })
    }))
}

fn link(
    source: &Incident,
    other: &SimilarityFeatures,
    kind: LinkKind,
    scored: Scored,
    now: i64,
) -> serde_json::Result<Link> {
    Ok(Link {
        id: config::ider::generate(),
        org_id: source.org_id.clone(),
        incident_id: source.id.clone(),
        related_incident_id: other.incident_id.clone(),
        kind: kind.as_str().to_owned(),
        score: Some(scored.score),
        reasons: serde_json::to_string(&scored.reasons)?,
        merge_record: None,
        source: "auto".to_owned(),
        state: LinkState::Suggested.as_str().to_owned(),
        created_by: "system".to_owned(),
        created_at: now,
        updated_at: now,
        deleted_at: None,
    })
}

#[cfg(all(test, not(feature = "enterprise")))]
#[tokio::test]
async fn s41_housekeeping_v2_off() {
    enqueue_similarity("org", "incident").await;
    seed_backfills().await.unwrap();
}

#[cfg(all(test, feature = "enterprise"))]
mod tests;
