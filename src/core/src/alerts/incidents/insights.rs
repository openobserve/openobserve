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

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    num::NonZeroUsize,
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};

use common::meta::incidents_v2::incidents_v2_enabled;
use config::meta::{
    alerts::{
        action_items::{ActionItemKind, ActionItemState},
        incident_fields::CustomerImpact,
        incidents::{
            IncidentEvent, IncidentEventType, IncidentSeverity, IncidentTopology, affected_services,
        },
        insights::{
            AfterCompletion, AlertAggregate, BlindSpotAggregate, CauseRecurrence,
            FingerprintRecurrence, InsightsQuery, InsightsResponse, InsightsTotals, Recurrence,
            SeverityWeek, TeamActionItems, TimeAggregate, TimeMetric,
        },
        similarity::{RecurrenceRow, recurrence_counts, reviewed_cause},
    },
    oncall::{
        rca_run::{BlindSpotAxis, BlindSpotFix},
        response::ResolutionCause,
    },
};
use infra::{
    db::get_orm_client_rw,
    table::incident_insights::{
        self, ActionRow, IncidentRow, Population, RelatedRows, ReviewCounts,
    },
};
use lru::LruCache;
use parking_lot::Mutex;
use serde::Deserialize;

use super::action_items::recurrences_after;

const DAY_US: i64 = 24 * 60 * 60 * 1_000_000;
const WEEK_US: i64 = 7 * DAY_US;
const MAX_RANGE_US: i64 = 365 * DAY_US;
const CACHE_CAPACITY: NonZeroUsize = NonZeroUsize::new(16).unwrap();
const CACHE_TTL: Duration = Duration::from_secs(10 * 60);
const BUCKET_US: i64 = 10 * 60 * 1_000_000;
const PAGE_SIZE: u64 = 250;
const TOP_LIMIT: usize = 10;
const MIN_PERCENTILE_N: usize = 10;
const SEVERITIES: [IncidentSeverity; 4] = [
    IncidentSeverity::P1,
    IncidentSeverity::P2,
    IncidentSeverity::P3,
    IncidentSeverity::P4,
];
const METRICS: [TimeMetric; 4] = [
    TimeMetric::Detect,
    TimeMetric::Ack,
    TimeMetric::Mitigate,
    TimeMetric::Resolve,
];
static CACHE: LazyLock<Mutex<LruCache<CacheKey, CacheEntry>>> =
    LazyLock::new(|| Mutex::new(LruCache::new(CACHE_CAPACITY)));

#[derive(Debug, thiserror::Error)]
pub enum InsightsError {
    #[error("Incidents v2 is disabled")]
    Disabled,
    #[error("Insights requires an ordered time range of no more than 365 days")]
    InvalidRange,
    #[error("Could not load incident Insights: {0}")]
    Load(anyhow::Error),
}

impl From<sea_orm::DbErr> for InsightsError {
    fn from(error: sea_orm::DbErr) -> Self {
        Self::Load(error.into())
    }
}

#[derive(Clone, Eq, Hash, PartialEq)]
struct CacheKey {
    org: String,
    team: Option<String>,
    service: Option<String>,
    start: i64,
    end: i64,
    can_read_cases: bool,
}

impl CacheKey {
    fn new(org: &str, query: &InsightsQuery, can_read_cases: bool) -> Self {
        let start = query
            .start_time
            .saturating_sub(query.start_time.rem_euclid(BUCKET_US));
        let end_remainder = query.end_time.rem_euclid(BUCKET_US);
        let end = query
            .end_time
            .saturating_add((BUCKET_US - end_remainder) % BUCKET_US);
        Self {
            org: org.to_owned(),
            team: query.team.clone(),
            service: query.service.clone(),
            start,
            end,
            can_read_cases,
        }
    }

    fn scope(&self) -> Population<'_> {
        Population {
            org: &self.org,
            start: self.start,
            end: self.end,
            team: self.team.as_deref(),
            can_read_cases: self.can_read_cases,
        }
    }
}

struct CacheEntry {
    snapshot: Arc<Snapshot>,
    inserted: Instant,
}

struct Snapshot {
    facts: Vec<Fact>,
    computed_at: i64,
}

struct Fact {
    id: String,
    first_alert_at: i64,
    severity: IncidentSeverity,
    customer_impact: Option<CustomerImpact>,
    times: [Option<i64>; METRICS.len()],
    fingerprint: Option<String>,
    reviewed_cause: Option<ResolutionCause>,
    actions: Vec<ActionRow>,
    reopened: bool,
    reviews: ReviewCounts,
    alerts: Vec<(String, String)>,
    blind_spots: HashSet<(BlindSpotAxis, BlindSpotFix)>,
}

impl Fact {
    fn from_row(row: IncidentRow, related: &mut RelatedRows) -> Self {
        let timeline = related.events.remove(&row.id).unwrap_or_default();
        let results = related.results.remove(&row.id).unwrap_or_default();
        let customer_impact = match row.customer_impact.as_deref() {
            Some("confirmed") => Some(CustomerImpact::Confirmed),
            Some("none") => Some(CustomerImpact::None),
            _ => None,
        };
        let severity = row.severity.parse().unwrap_or_else(|error| {
            log::warn!(
                "[incidents] invalid severity in Insights for {}: {error}",
                row.id
            );
            IncidentSeverity::default()
        });
        Self {
            times: elapsed_times(&row, &timeline),
            severity,
            customer_impact,
            first_alert_at: row.first_alert_at,
            fingerprint: row.group_fingerprint,
            reviewed_cause: reviewed_cause(row.cause_reviewed_at, row.resolution_cause.as_deref()),
            actions: related.action_items.remove(&row.id).unwrap_or_default(),
            reopened: timeline
                .iter()
                .any(|event| matches!(event.event_type, IncidentEventType::Reopened { .. })),
            reviews: related.reviews.remove(&row.id).unwrap_or_default(),
            alerts: related
                .alerts
                .remove(&row.id)
                .map_or_else(Vec::new, |counts| counts.groups)
                .into_iter()
                .map(|alert| (alert.alert_id, alert.alert_name))
                .collect(),
            blind_spots: blind_spots(&row.id, &results),
            id: row.id,
        }
    }
}

#[derive(Deserialize)]
struct ResultClues {
    #[serde(default)]
    blind_spots: Vec<BlindSpotKind>,
}

#[derive(Deserialize)]
struct BlindSpotKind {
    axis: BlindSpotAxis,
    fix: BlindSpotFix,
}

#[derive(Default)]
struct Sample {
    durations: Vec<i64>,
    not_verified: usize,
}

impl Sample {
    fn finish(mut self, severity: IncidentSeverity, metric: TimeMetric) -> TimeAggregate {
        let n = self.durations.len();
        self.durations.sort_unstable();
        let (median, p90, raw) = if n < MIN_PERCENTILE_N {
            (None, None, Some(self.durations))
        } else {
            (
                Some(percentile(&self.durations, 50)),
                Some(percentile(&self.durations, 90)),
                None,
            )
        };
        TimeAggregate {
            severity,
            metric,
            n,
            median,
            p90,
            raw,
            not_verified: self.not_verified,
        }
    }
}

pub async fn get(
    org: &str,
    query: InsightsQuery,
    can_read_cases: bool,
) -> Result<InsightsResponse, InsightsError> {
    if !incidents_v2_enabled() {
        return Err(InsightsError::Disabled);
    }
    if query.end_time < query.start_time
        || query.end_time.saturating_sub(query.start_time) > MAX_RANGE_US
    {
        return Err(InsightsError::InvalidRange);
    }
    let key = CacheKey::new(org, &query, can_read_cases);
    let snapshot = get_or_load(&key).await?;
    let facts = snapshot
        .facts
        .iter()
        .filter(|fact| (query.start_time..=query.end_time).contains(&fact.first_alert_at))
        .collect::<Vec<_>>();
    if facts.is_empty() {
        return Ok(aggregate(&[], query.end_time, snapshot.computed_at));
    }
    // Cached facts may predate a case reclassification or archive on another node.
    let scope = Population {
        start: query.start_time,
        end: query.end_time,
        ..key.scope()
    };
    let visible = incident_insights::visible_ids(get_orm_client_rw().await, &scope).await?;
    let facts = facts
        .into_iter()
        .filter(|fact| visible.contains(&fact.id))
        .collect::<Vec<_>>();
    Ok(aggregate(&facts, query.end_time, snapshot.computed_at))
}

async fn get_or_load(key: &CacheKey) -> Result<Arc<Snapshot>, InsightsError> {
    {
        let mut cache = CACHE.lock();
        if let Some(entry) = cache.get(key) {
            if entry.inserted.elapsed() < CACHE_TTL {
                return Ok(Arc::clone(&entry.snapshot));
            }
            cache.pop(key);
        }
    }
    let fresh = Arc::new(load(key).await?);
    CACHE.lock().put(
        key.clone(),
        CacheEntry {
            snapshot: Arc::clone(&fresh),
            inserted: Instant::now(),
        },
    );
    Ok(fresh)
}

async fn load(key: &CacheKey) -> Result<Snapshot, InsightsError> {
    let db = get_orm_client_rw().await;
    let computed_at = chrono::Utc::now().timestamp_micros();
    let scope = key.scope();
    let mut facts = Vec::new();
    let mut after = None::<String>;
    loop {
        let mut rows =
            incident_insights::population(db, &scope, after.as_deref(), PAGE_SIZE).await?;
        let Some(last) = rows.last() else {
            break;
        };
        after = Some(last.id.clone());
        rows.retain(|row| matches_service(row, key.service.as_deref()));
        if rows.is_empty() {
            continue;
        }
        let ids = rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>();
        let mut related = incident_insights::related(db, &key.org, &ids, computed_at).await?;
        facts.extend(
            rows.into_iter()
                .map(|row| Fact::from_row(row, &mut related)),
        );
    }
    Ok(Snapshot { facts, computed_at })
}

fn matches_service(row: &IncidentRow, service: Option<&str>) -> bool {
    let Some(service) = service else {
        return true;
    };
    let topology =
        row.topology_context
            .as_ref()
            .and_then(|raw| match IncidentTopology::deserialize(raw) {
                Ok(topology) => Some(topology),
                Err(error) => {
                    log::warn!(
                        "[incidents] invalid topology in Insights for {}: {error}",
                        row.id
                    );
                    None
                }
            });
    affected_services(&row.group_values, topology.as_ref())
        .iter()
        .any(|name| name == service)
}

fn elapsed_times(row: &IncidentRow, timeline: &[IncidentEvent]) -> [Option<i64>; METRICS.len()] {
    let detected = timeline
        .iter()
        .find_map(|event| {
            matches!(event.event_type, IncidentEventType::Declared { .. })
                .then_some(event.timestamp)
        })
        .unwrap_or(row.first_alert_at);
    let ack = timeline
        .iter()
        .filter_map(|event| match &event.event_type {
            IncidentEventType::Acknowledged { .. } => Some(event.timestamp),
            IncidentEventType::AssignmentChanged {
                to: Some(_),
                via: Some(via),
                ..
            } if via == "ack" => Some(event.timestamp),
            _ => None,
        })
        .chain(row.acknowledged_at)
        .min();
    let start = row.impact_start_at.unwrap_or(row.first_alert_at);
    [Some(detected), ack, row.mitigated_at, row.resolved_at]
        .map(|at| at.map(|at| at.saturating_sub(start).max(0)))
}

fn blind_spots(id: &str, results: &[String]) -> HashSet<(BlindSpotAxis, BlindSpotFix)> {
    let mut spots = HashSet::new();
    for result in results {
        match serde_json::from_str::<ResultClues>(result) {
            Ok(result) => spots.extend(
                result
                    .blind_spots
                    .into_iter()
                    .map(|spot| (spot.axis, spot.fix)),
            ),
            Err(error) => {
                log::warn!("[incidents] invalid RCA result in Insights for {id}: {error}")
            }
        }
    }
    spots
}

fn aggregate(facts: &[&Fact], end: i64, computed_at: i64) -> InsightsResponse {
    InsightsResponse {
        by_severity_week: severity_weeks(facts),
        times: time_aggregates(facts),
        recurrence: recurrence(facts, end),
        action_items: team_action_items(facts, computed_at),
        reviews_overdue: facts.iter().map(|fact| fact.reviews.overdue).sum(),
        top_blind_spots: top_blind_spots(facts),
        noisiest_alerts: noisiest_alerts(facts),
        computed_at,
        totals: Some(totals(facts)),
    }
}

fn totals(facts: &[&Fact]) -> InsightsTotals {
    let mut totals = InsightsTotals {
        incidents: facts.len(),
        ..Default::default()
    };
    for fact in facts {
        totals.reviews_required += fact.reviews.required;
        totals.reviews_on_time += fact.reviews.on_time;
        if fact.reopened {
            let count = match fact.severity {
                IncidentSeverity::P1 => &mut totals.reopened.p1,
                IncidentSeverity::P2 => &mut totals.reopened.p2,
                IncidentSeverity::P3 => &mut totals.reopened.p3,
                IncidentSeverity::P4 => &mut totals.reopened.p4,
            };
            *count += 1;
        }
    }
    totals
}

fn severity_weeks(facts: &[&Fact]) -> Vec<SeverityWeek> {
    let mut weeks = BTreeMap::<i64, SeverityWeek>::new();
    for fact in facts {
        let week = monday(fact.first_alert_at);
        let counts = weeks.entry(week).or_insert_with(|| SeverityWeek {
            week,
            ..Default::default()
        });
        let severity_count = match fact.severity {
            IncidentSeverity::P1 => &mut counts.p1,
            IncidentSeverity::P2 => &mut counts.p2,
            IncidentSeverity::P3 => &mut counts.p3,
            IncidentSeverity::P4 => &mut counts.p4,
        };
        *severity_count += 1;
        match fact.customer_impact {
            Some(CustomerImpact::Confirmed) => counts.impacting += 1,
            Some(CustomerImpact::None) => counts.no_impact += 1,
            Some(CustomerImpact::Unknown) | None => {}
        }
    }
    weeks.into_values().collect()
}

fn monday(at: i64) -> i64 {
    let days_from_monday = (at.rem_euclid(WEEK_US) + 3 * DAY_US).rem_euclid(WEEK_US);
    at.saturating_sub(days_from_monday)
}

fn time_aggregates(facts: &[&Fact]) -> Vec<TimeAggregate> {
    let mut cells: [[Sample; METRICS.len()]; SEVERITIES.len()] = Default::default();
    for fact in facts {
        let severity = match fact.severity {
            IncidentSeverity::P1 => 0,
            IncidentSeverity::P2 => 1,
            IncidentSeverity::P3 => 2,
            IncidentSeverity::P4 => 3,
        };
        for ((sample, metric), duration) in cells[severity].iter_mut().zip(METRICS).zip(fact.times)
        {
            match duration {
                Some(duration) => sample.durations.push(duration),
                None if metric == TimeMetric::Mitigate => sample.not_verified += 1,
                None => {}
            }
        }
    }
    cells
        .into_iter()
        .zip(SEVERITIES)
        .flat_map(|(samples, severity)| {
            samples
                .into_iter()
                .zip(METRICS)
                .map(move |(sample, metric)| sample.finish(severity, metric))
        })
        .collect()
}

fn percentile(values: &[i64], percentile_rank: usize) -> i64 {
    let rank = (values.len() - 1) * percentile_rank;
    let (lower, upper) = (values[rank / 100], values[rank.div_ceil(100)]);
    lower + ((i128::from(upper - lower) * (rank % 100) as i128) / 100) as i64
}

fn recurrence(facts: &[&Fact], end: i64) -> Recurrence {
    let counts = recurrence_counts(
        facts.iter().map(|fact| RecurrenceRow {
            first_alert_at: fact.first_alert_at,
            fingerprint: fact.fingerprint.as_deref(),
            reviewed_cause: fact.reviewed_cause,
            ..Default::default()
        }),
        end,
    );
    let mut fingerprints = counts.by_fingerprint.into_iter().collect::<Vec<_>>();
    let mut causes = counts.by_reviewed_cause.into_iter().collect::<Vec<_>>();
    fingerprints.sort_unstable_by_key(|(name, count)| (std::cmp::Reverse(*count), *name));
    causes.sort_unstable_by_key(|(name, count)| (std::cmp::Reverse(*count), *name));
    Recurrence {
        top_fingerprints: fingerprints
            .into_iter()
            .take(TOP_LIMIT)
            .map(|(key, counts)| FingerprintRecurrence::new(key, counts))
            .collect(),
        top_reviewed_causes: causes
            .into_iter()
            .take(TOP_LIMIT)
            .filter_map(|(key, counts)| {
                ResolutionCause::from_str_opt(key).map(|class| CauseRecurrence::new(class, counts))
            })
            .collect(),
        after_completion: after_completion(facts),
    }
}

fn after_completion(facts: &[&Fact]) -> Vec<AfterCompletion> {
    let occurrences = facts
        .iter()
        .filter_map(|fact| Some((fact.fingerprint.as_deref()?, fact.first_alert_at)))
        .collect::<Vec<_>>();
    let mut after = Vec::new();
    for fact in facts {
        let Some(fingerprint) = fact.fingerprint.as_deref() else {
            continue;
        };
        for item in &fact.actions {
            let Some(done_at) = item.done_at.filter(|_| {
                item.kind == ActionItemKind::Prevent.as_str()
                    && item.state == ActionItemState::Done.as_str()
            }) else {
                continue;
            };
            let (before, after_count) =
                recurrences_after(occurrences.iter().copied(), fingerprint, done_at);
            after.push(AfterCompletion {
                item_id: item.id.clone(),
                title: item.title.clone(),
                before,
                after: after_count,
            });
        }
    }
    after.sort_unstable_by(|left, right| left.item_id.cmp(&right.item_id));
    after
}

fn team_action_items(facts: &[&Fact], now: i64) -> Vec<TeamActionItems> {
    let mut teams = BTreeMap::<_, TeamActionItems>::new();
    for item in facts.iter().flat_map(|fact| &fact.actions) {
        let row = teams
            .entry(item.owner_team_id.as_deref())
            .or_insert_with(|| TeamActionItems {
                team_id: item.owner_team_id.clone(),
                ..Default::default()
            });
        if item.state == ActionItemState::Done.as_str() {
            row.done += 1;
        } else {
            row.open += 1;
            if item.due_at.is_some_and(|due| due < now) {
                row.overdue += 1;
            }
        }
    }
    teams.into_values().collect()
}

fn top_blind_spots(facts: &[&Fact]) -> Vec<BlindSpotAggregate> {
    let mut by_spot = HashMap::new();
    for spot in facts.iter().flat_map(|fact| &fact.blind_spots) {
        *by_spot.entry(*spot).or_insert(0) += 1;
    }
    let mut ranked = by_spot.into_iter().collect::<Vec<_>>();
    ranked.sort_unstable_by_key(|((axis, fix), count)| {
        (std::cmp::Reverse(*count), *axis as u8, *fix as u8)
    });
    ranked
        .into_iter()
        .take(TOP_LIMIT)
        .map(|((axis, fix), incidents)| BlindSpotAggregate {
            axis,
            fix,
            incidents,
        })
        .collect()
}

fn noisiest_alerts(facts: &[&Fact]) -> Vec<AlertAggregate> {
    let mut by_id = HashMap::<&str, (&str, i64, usize)>::new();
    for fact in facts {
        for (id, name) in &fact.alerts {
            let value = by_id.entry(id).or_insert((name, fact.first_alert_at, 0));
            if (fact.first_alert_at, name.as_str()) > (value.1, value.0) {
                (value.0, value.1) = (name, fact.first_alert_at);
            }
            value.2 += 1;
        }
    }
    let mut ranked = by_id.into_iter().collect::<Vec<_>>();
    ranked.sort_unstable_by_key(|(id, (_, _, count))| (std::cmp::Reverse(*count), *id));
    ranked
        .into_iter()
        .take(TOP_LIMIT)
        .map(|(id, (name, _, incidents))| AlertAggregate {
            alert_id: id.to_owned(),
            name: name.to_owned(),
            incidents,
        })
        .collect()
}

#[cfg(all(test, feature = "enterprise"))]
mod tests;
