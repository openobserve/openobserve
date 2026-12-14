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

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    future::Future,
};

use config::meta::alerts::incident_links::LinkDirection;
use infra::{
    dist_lock::{self, TryLock},
    table::{
        alert_incident_links::{self, IncidentSummary, WITHDRAWN},
        entity::alert_incident_links as link_rows,
    },
};
use o2_enterprise::enterprise::super_cluster::queue::{IncidentLinkMessage, incident_link};
use promql_service::search::CallerKind;

use super::{
    linker::{Linker, PairLink},
    rules::{DAY, LinkIncident, MICROS_PER_MINUTE, RESOLVED_GRACE, baseline_end, candidates},
};
use crate::{
    alerts::membership_provider::graph_edges_fetched,
    traces::service_graph::v4::{
        self,
        read::{Fetched, ReadBudget},
        slices::{Grid, SLICE_MICROS},
    },
};

/// An incident is linked in the passes of its first hour.
const COHORT_WINDOW: i64 = 60 * MICROS_PER_MINUTE;
const COHORT_MAX: u64 = 200;
/// Candidates open up to four hours before the oldest of the cohort.
const CANDIDATE_LOOKBACK: i64 = 240 * MICROS_PER_MINUTE;
const EVIDENCE_PAD: i64 = 30 * MICROS_PER_MINUTE;
/// The pass interval; each org runs at most once in it across all scheduler nodes.
pub const LINK_INTERVAL_SECS: u64 = 300;
const LAST_PASS_PREFIX: &str = "/incident_links/last_pass/";
/// Bounds the pass's slice read, and its timeout the hub read; past a limit the pass fails and
/// its stored links stay as they are.
const SLICE_READ: ReadBudget = ReadBudget {
    max_series: 3_000,
    timeout_secs: 30,
};
/// The slice read reaches back at most this far before its end, for the oldest baseline day.
const MAX_READ_SPAN: i64 = 2 * DAY;

type Pair = (String, String);

/// How a pass over one org ended.
#[derive(Debug, PartialEq, Eq)]
enum Ran<T> {
    Done(T),
    /// Another node holds the org's lock; the next tick tries again.
    Held,
    /// Another region took the scheduler claim while this node waited.
    ClaimMoved,
    /// Another node already ran the org in this interval.
    Recent,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct Summary {
    pairs: usize,
    written: usize,
}

/// The pairs a pass can judge, the services to read for them, and the services a metrics
/// selector cannot name, whose pairs stay as they are.
struct Askable<'a> {
    known: Vec<(&'a Pair, &'a LinkIncident, &'a LinkIncident)>,
    services: Vec<String>,
    skipped: Vec<String>,
}

/// Links the recent incidents of every org. `owns_claim` is read before the pass and again under
/// each org's lock, since the election is advisory: two regions that start together can both run.
pub async fn run_links<F, Fut>(owns_claim: F) -> anyhow::Result<()>
where
    F: Fn() -> Fut,
    Fut: Future<Output = bool>,
{
    if !o2_enterprise::enterprise::license::check_features(&[
        config::meta::feature::Feature::Incidents,
    ]) {
        return Ok(());
    }
    let flush_secs = v4::Settings::from_config().flush_secs;
    if !slices_fill(flush_secs) {
        log::warn!(
            "[INCIDENT_LINKS] the service graph flushes every {flush_secs}s, too slow to fill \
             5-minute slices; skipping the pass and keeping stored links"
        );
        return Ok(());
    }
    let list_orgs = async || {
        let orgs = crate::organization::list_all_orgs(None).await?;
        Ok(orgs.into_iter().map(|o| o.identifier).collect())
    };
    run_pass(owns_claim, list_orgs).await
}

async fn run_pass<F, Fut>(
    owns_claim: F,
    list_orgs: impl AsyncFn() -> anyhow::Result<Vec<String>>,
) -> anyhow::Result<()>
where
    F: Fn() -> Fut,
    Fut: Future<Output = bool>,
{
    if !owns_claim().await {
        return Ok(());
    }
    let orgs = list_orgs().await?;
    for org in unblocked(orgs, crate::db::org_status::is_blocked) {
        let now = config::utils::time::now_micros();
        match has_cohort(&org, now).await {
            Ok(false) => continue,
            Ok(true) => {}
            Err(e) => {
                log::error!("[INCIDENT_LINKS] cohort of {org} unreadable: {e}");
                continue;
            }
        }
        match run_org_locked(&org, now, &owns_claim).await {
            Ok(Ran::Done(summary)) => log::debug!("[INCIDENT_LINKS] {org}: {summary:?}"),
            Ok(Ran::Held) => log::debug!("[INCIDENT_LINKS] {org} is held by another node"),
            Ok(Ran::Recent) => log::debug!("[INCIDENT_LINKS] {org} already ran in this interval"),
            Ok(Ran::ClaimMoved) => {
                log::info!(
                    "[INCIDENT_LINKS] this cluster no longer holds the job claim, ending the pass"
                );
                break;
            }
            Err(e) => log::error!("[INCIDENT_LINKS] {org} failed: {e}"),
        }
    }
    Ok(())
}

/// A slice's `increase` needs two rollup samples in it; with fewer every slice reads 0.
fn slices_fill(flush_secs: u64) -> bool {
    i64::try_from(flush_secs).is_ok_and(|secs| secs.saturating_mul(2_000_000) <= SLICE_MICROS)
}

/// An org pending deletion, or already past it, gets no new links.
fn unblocked(orgs: Vec<String>, is_blocked: impl Fn(&str) -> bool) -> Vec<String> {
    orgs.into_iter().filter(|org| !is_blocked(org)).collect()
}

async fn has_cohort(org: &str, now: i64) -> anyhow::Result<bool> {
    let newest = alert_incident_links::opened_since(org, now - COHORT_WINDOW, 1).await?;
    Ok(!newest.is_empty())
}

/// The claim is read after the lock, so a node that waited for the lock does not run an org
/// whose region lost it.
async fn run_org_locked<F, Fut>(org: &str, now: i64, owns_claim: &F) -> anyhow::Result<Ran<Summary>>
where
    F: Fn() -> Fut,
    Fut: Future<Output = bool>,
{
    let TryLock::Acquired(locker) = dist_lock::try_lock(&format!("/incident_links/{org}")).await?
    else {
        return Ok(Ran::Held);
    };
    let result = if owns_claim().await {
        once_per_interval(org, now, || run_org(org, now)).await
    } else {
        Ok(Ran::ClaimMoved)
    };
    if let Err(e) = dist_lock::unlock(&locker).await {
        log::warn!("[INCIDENT_LINKS] lock release failed: {e}");
    }
    result
}

/// Node ticks are not aligned, so the lock alone lets a node that takes it later in the interval
/// run the org again.
async fn once_per_interval<F, Fut>(org: &str, now: i64, run: F) -> anyhow::Result<Ran<Summary>>
where
    F: Fn() -> Fut,
    Fut: Future<Output = anyhow::Result<Summary>>,
{
    let db = infra::db::get_db().await;
    let key = format!("{LAST_PASS_PREFIX}{org}");
    // A lagging replica could miss the marker another node just wrote.
    let last = db.get_with_revision_primary(&key).await?;
    let last = last.and_then(|(v, _)| String::from_utf8_lossy(&v).parse::<i64>().ok());
    if last.is_some_and(|last| now - last < LINK_INTERVAL_SECS as i64 * 1_000_000) {
        return Ok(Ran::Recent);
    }
    let summary = run().await?;
    db.put(&key, now.to_string().into(), infra::db::NO_NEED_WATCH, None)
        .await?;
    Ok(Ran::Done(summary))
}

async fn run_org(org: &str, now: i64) -> anyhow::Result<Summary> {
    let cohort = alert_incident_links::opened_since(org, now - COHORT_WINDOW, COHORT_MAX).await?;
    let Some(oldest) = cohort.iter().map(|i| i.first_alert_at).min() else {
        return Ok(Summary::default());
    };
    let cohort_ids: Vec<String> = cohort.iter().map(|i| i.id.clone()).collect();
    let stored = alert_incident_links::of_incidents(org, &cohort_ids).await?;
    let mut rows = alert_incident_links::unresolved_ops(org).await?;
    let live_since = (oldest - CANDIDATE_LOOKBACK, now - RESOLVED_GRACE);
    rows.extend(alert_incident_links::resolved_since(org, live_since).await?);
    rows.extend(cohort);
    let known: HashSet<&str> = rows.iter().map(|i| i.id.as_str()).collect();
    let partners: Vec<String> = stored
        .iter()
        .flat_map(|l| [&l.incident_a, &l.incident_b])
        .filter(|id| !known.contains(id.as_str()))
        .cloned()
        .collect();
    rows.extend(alert_incident_links::ops_by_ids(org, &partners).await?);
    let pool = distinct(rows);

    let pairs = tried_pairs(&cohort_ids, &pool, &stored, now);
    if pairs.is_empty() {
        return Ok(Summary::default());
    }
    let newest = latest_onset(&pool, &cohort_ids);
    let desired = judge(org, &pool, &pairs, newest, now).await?;
    let held: HashMap<Pair, link_rows::Model> = stored
        .into_iter()
        .map(|l| ((l.incident_a.clone(), l.incident_b.clone()), l))
        .collect();
    let changed = changes(org, &desired, &held, now);
    let written = write_published(
        changed,
        async |row| publish(row).await,
        async |row| Ok(alert_incident_links::apply_newer(row).await?),
    )
    .await?;
    Ok(Summary {
        pairs: pairs.len(),
        written,
    })
}

/// A row whose publish fails is not written, so the next pass finds it changed and retries. `put`
/// says whether the row was newer than the stored one.
async fn write_published(
    rows: Vec<link_rows::Model>,
    publish: impl AsyncFn(&link_rows::Model) -> anyhow::Result<()>,
    put: impl AsyncFn(link_rows::Model) -> anyhow::Result<bool>,
) -> anyhow::Result<usize> {
    let mut written = 0;
    for row in rows {
        if let Err(e) = publish(&row).await {
            log::error!("[SUPER_CLUSTER] Failed to publish an incident link: {e}");
            continue;
        }
        if put(row).await? {
            written += 1;
        }
    }
    Ok(written)
}

/// Reads the calls of the services these pairs touch and judges each pair.
async fn judge(
    org: &str,
    pool: &[LinkIncident],
    pairs: &BTreeSet<Pair>,
    latest_cohort_onset: i64,
    now: i64,
) -> anyhow::Result<BTreeMap<Pair, Option<PairLink>>> {
    let by_id: HashMap<&str, &LinkIncident> = pool.iter().map(|i| (i.id.as_str(), i)).collect();
    let Askable {
        known,
        services,
        skipped,
    } = askable(pairs, &by_id);
    if !skipped.is_empty() {
        log::warn!("[INCIDENT_LINKS] {org}: services {skipped:?} cannot be named in a query");
    }
    let end = now.min(latest_cohort_onset + EVIDENCE_PAD);
    let Some(grid) = read_grid(&known, end) else {
        return Ok(BTreeMap::new());
    };
    let filter = v4::read::ReadFilter::default();
    let slices = v4::read::fetch_edge_slices(org, &filter, &services, grid, SLICE_READ).await?;
    let slices = whole(slices, "edge slice")?;
    let hub_read = (now, CallerKind::Background);
    let hub_edges = graph_edges_fetched(org, hub_read, SLICE_READ.timeout_secs, true).await?;
    let hub_edges = whole(hub_edges, "hub")?;
    let mut linker = Linker::new(slices, hub_edges);
    Ok(known
        .into_iter()
        .map(|(pair, x, y)| (pair.clone(), linker.link(x, y)))
        .collect())
}

fn askable<'a>(pairs: &'a BTreeSet<Pair>, by_id: &HashMap<&str, &'a LinkIncident>) -> Askable<'a> {
    let mut skipped = BTreeSet::new();
    let mut services = BTreeSet::new();
    let mut known = Vec::new();
    for pair in pairs {
        let (Some(x), Some(y)) = (by_id.get(pair.0.as_str()), by_id.get(pair.1.as_str())) else {
            continue;
        };
        let named: Vec<&str> = [x, y].iter().filter_map(|i| i.service.as_deref()).collect();
        let unnamable: Vec<&str> = named
            .iter()
            .copied()
            .filter(|s| !v4::read::is_quotable(s))
            .collect();
        if unnamable.is_empty() {
            services.extend(named.into_iter().map(str::to_string));
            known.push((pair, *x, *y));
        } else {
            skipped.extend(unnamable.into_iter().map(str::to_string));
        }
    }
    Askable {
        known,
        services: services.into_iter().collect(),
        skipped: skipped.into_iter().collect(),
    }
}

/// From the oldest baseline day to `end`, reaching back at most [MAX_READ_SPAN]; a pair's window
/// and dependency day start after its baseline day. None without pairs.
fn read_grid(known: &[(&Pair, &LinkIncident, &LinkIncident)], end: i64) -> Option<Grid> {
    let oldest = known
        .iter()
        .map(|(_, x, y)| baseline_end(x, y) - DAY)
        .min()?;
    Some(Grid::spanning(oldest.max(end - MAX_READ_SPAN), end))
}

/// A partial read fails the pass, so the org's stored verdicts stay as they are.
fn whole<T>(fetched: Fetched<T>, what: &str) -> anyhow::Result<T> {
    anyhow::ensure!(
        fetched.warnings.is_empty(),
        "the {what} read may be partial: {:?}",
        fetched.warnings
    );
    Ok(fetched.value)
}

fn latest_onset(pool: &[LinkIncident], cohort_ids: &[String]) -> i64 {
    pool.iter()
        .filter(|i| cohort_ids.contains(&i.id))
        .map(|i| i.onset)
        .max()
        .unwrap_or_default()
}

fn distinct(rows: Vec<IncidentSummary>) -> Vec<LinkIncident> {
    let mut seen = HashSet::new();
    rows.iter()
        .filter(|r| seen.insert(r.id.clone()))
        .map(LinkIncident::new)
        .collect()
}

/// Every pair the cohort tries: each cohort incident against its candidates, and against the
/// incidents it is linked to, whatever their state; a pair of two cohort incidents once.
fn tried_pairs(
    cohort_ids: &[String],
    pool: &[LinkIncident],
    stored: &[link_rows::Model],
    now: i64,
) -> BTreeSet<Pair> {
    let mut pairs = BTreeSet::new();
    for n in pool.iter().filter(|i| cohort_ids.contains(&i.id)) {
        let linked: HashSet<String> = stored
            .iter()
            .filter(|l| l.direction != WITHDRAWN)
            .filter_map(|l| match (l.incident_a == n.id, l.incident_b == n.id) {
                (true, _) => Some(l.incident_b.clone()),
                (_, true) => Some(l.incident_a.clone()),
                _ => None,
            })
            .collect();
        for m in candidates(n, pool, &linked, now) {
            pairs.insert(alert_incident_links::pair_key(&n.id, &m.id));
        }
    }
    pairs
}

/// The rows a pass writes: a link that is new or differs from the stored one, and a stored
/// link the rules no longer give as withdrawn; unchanged links are left alone.
fn changes(
    org: &str,
    desired: &BTreeMap<Pair, Option<PairLink>>,
    held: &HashMap<Pair, link_rows::Model>,
    now: i64,
) -> Vec<link_rows::Model> {
    let mut changed = Vec::new();
    for (pair, want) in desired {
        let stored = held.get(pair);
        match (want, stored) {
            (Some(link), _) => {
                let row = row_of(org, pair, link, stored, now);
                let same =
                    stored.is_some_and(|s| (&s.direction, &s.path) == (&row.direction, &row.path));
                if !same {
                    changed.push(row);
                }
            }
            (None, Some(s)) if s.direction != WITHDRAWN => changed.push(link_rows::Model {
                direction: WITHDRAWN.to_string(),
                updated_at: now,
                ..s.clone()
            }),
            (None, _) => {}
        }
    }
    changed
}

fn row_of(
    org: &str,
    (a, b): &Pair,
    link: &PairLink,
    stored: Option<&link_rows::Model>,
    now: i64,
) -> link_rows::Model {
    let direction = match &link.cause {
        Some(cause) if cause == a => LinkDirection::AToB,
        Some(_) => LinkDirection::BToA,
        None => LinkDirection::None,
    };
    link_rows::Model {
        org_id: org.to_string(),
        incident_a: a.clone(),
        incident_b: b.clone(),
        direction: direction.as_str().to_string(),
        path: serde_json::to_string(&link.path).unwrap_or_else(|_| "[]".to_string()),
        created_at: stored.map_or(now, |s| s.created_at),
        updated_at: now,
    }
}

/// Only the scheduler region computes links; the others take them from the queue.
async fn publish(row: &link_rows::Model) -> anyhow::Result<()> {
    let replicates = o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled
        && !config::get_config().common.local_mode;
    if !replicates {
        return Ok(());
    }
    let msg = IncidentLinkMessage { link: row.clone() };
    incident_link(&msg).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::incident_links::LinkPathEdge;

    use super::*;

    const NOW: i64 = 1_800_000_000_000_000;
    const MIN: i64 = MICROS_PER_MINUTE;

    fn incident(id: &str, service: &str, ago_min: i64) -> LinkIncident {
        LinkIncident {
            id: id.to_string(),
            onset: NOW - ago_min * MIN,
            unresolved: true,
            resolved_at: None,
            service: Some(service.to_string()),
            cluster: None,
            namespace: None,
            environment: None,
        }
    }

    fn link_row(a: &str, b: &str, direction: &str, path: &str) -> link_rows::Model {
        link_rows::Model {
            org_id: "acme".to_string(),
            incident_a: a.to_string(),
            incident_b: b.to_string(),
            direction: direction.to_string(),
            path: path.to_string(),
            created_at: 7,
            updated_at: 8,
        }
    }

    fn edge() -> LinkPathEdge {
        LinkPathEdge {
            client: "checkout".to_string(),
            server: "payments".to_string(),
            trace_stream: "default".to_string(),
            agent_env: String::new(),
            evidence: vec![],
        }
    }

    fn found(cause: Option<&str>) -> Option<PairLink> {
        Some(PairLink {
            cause: cause.map(str::to_string),
            path: vec![edge()],
        })
    }

    fn pair(a: &str, b: &str) -> Pair {
        (a.to_string(), b.to_string())
    }

    #[test]
    fn a_flush_slower_than_half_a_slice_skips_the_pass() {
        assert!(slices_fill(15));
        assert!(slices_fill(150));
        assert!(!slices_fill(151));
        assert!(!slices_fill(600));
        assert!(!slices_fill(u64::MAX));
    }

    #[test]
    fn the_read_starts_at_the_oldest_baseline_day_but_at_most_two_days_back() {
        let ab = pair("a", "b");
        let (a, b) = (incident("a", "checkout", 50), incident("b", "payments", 20));
        let old = incident("old", "ledger", 30 * 60);
        assert!(read_grid(&[], NOW).is_none());
        let recent = read_grid(&[(&ab, &a, &b)], NOW).unwrap();
        assert_eq!(recent.start, NOW - 80 * MIN - DAY);
        assert_eq!(recent.end(), NOW);
        let bounded = read_grid(&[(&ab, &a, &b), (&ab, &old, &b)], NOW).unwrap();
        assert_eq!(bounded.start, NOW - MAX_READ_SPAN);
    }

    fn desired(entries: Vec<(Pair, Option<PairLink>)>) -> BTreeMap<Pair, Option<PairLink>> {
        entries.into_iter().collect()
    }

    #[test]
    fn a_service_no_selector_can_name_leaves_out_only_its_own_pairs() {
        let pool = [
            incident("a", "checkout", 5),
            incident("b", "bad\tname", 5),
            incident("c", "payments", 5),
            incident("d", "ledger", 5),
        ];
        let by_id: HashMap<&str, &LinkIncident> = pool.iter().map(|i| (i.id.as_str(), i)).collect();
        let pairs = BTreeSet::from([pair("a", "b"), pair("c", "d"), pair("b", "c")]);
        let askable = askable(&pairs, &by_id);
        let kept: Vec<&Pair> = askable.known.iter().map(|(p, ..)| *p).collect();
        assert_eq!(kept, [&pair("c", "d")]);
        assert_eq!(askable.services, ["ledger", "payments"]);
        assert_eq!(askable.skipped, ["bad\tname"]);
    }

    #[test]
    fn a_partial_read_fails_the_pass_whatever_it_read() {
        let partial = Fetched {
            value: vec![1],
            warnings: vec!["PromQL result truncated from 9 to 3 series".to_string()],
        };
        let err = whole(partial, "hub").unwrap_err().to_string();
        assert!(err.contains("hub read may be partial") && err.contains("truncated"));
        let complete = Fetched {
            value: vec![1],
            warnings: vec![],
        };
        assert_eq!(whole(complete, "hub").unwrap(), vec![1]);
    }

    #[test]
    fn a_new_link_is_written_with_its_direction_from_the_smaller_id() {
        let want = desired(vec![
            (pair("a", "b"), found(Some("a"))),
            (pair("c", "d"), found(Some("d"))),
            (pair("e", "f"), found(None)),
        ]);
        let rows = changes("acme", &want, &HashMap::new(), NOW);
        let got: Vec<(&str, &str, i64, i64)> = rows
            .iter()
            .map(|r| {
                (
                    r.incident_a.as_str(),
                    r.direction.as_str(),
                    r.created_at,
                    r.updated_at,
                )
            })
            .collect();
        assert_eq!(
            got,
            [
                ("a", "a_to_b", NOW, NOW),
                ("c", "b_to_a", NOW, NOW),
                ("e", "none", NOW, NOW)
            ]
        );
        assert_eq!(rows[0].path, serde_json::to_string(&vec![edge()]).unwrap());
    }

    #[test]
    fn a_link_that_did_not_change_is_not_written() {
        let path = serde_json::to_string(&vec![edge()]).unwrap();
        let held = HashMap::from([(pair("a", "b"), link_row("a", "b", "a_to_b", &path))]);
        let same = desired(vec![(pair("a", "b"), found(Some("a")))]);
        assert!(changes("acme", &same, &held, NOW).is_empty());
    }

    #[test]
    fn a_changed_link_keeps_its_creation_time_and_takes_a_new_update_time() {
        let path = serde_json::to_string(&vec![edge()]).unwrap();
        let held = HashMap::from([(pair("a", "b"), link_row("a", "b", "none", &path))]);
        let upgraded = desired(vec![(pair("a", "b"), found(Some("b")))]);
        let rows = changes("acme", &upgraded, &held, NOW);
        assert_eq!(rows.len(), 1);
        assert_eq!(
            (
                rows[0].direction.as_str(),
                rows[0].created_at,
                rows[0].updated_at
            ),
            ("b_to_a", 7, NOW)
        );
    }

    #[test]
    fn a_dropped_link_becomes_withdrawn_once() {
        let held = HashMap::from([
            (pair("a", "b"), link_row("a", "b", "a_to_b", "[]")),
            (pair("c", "d"), link_row("c", "d", WITHDRAWN, "[]")),
        ]);
        let none = desired(vec![
            (pair("a", "b"), None),
            (pair("c", "d"), None),
            (pair("e", "f"), None),
        ]);
        let rows = changes("acme", &none, &held, NOW);
        assert_eq!(rows.len(), 1);
        assert_eq!(
            (
                rows[0].incident_a.as_str(),
                rows[0].direction.as_str(),
                rows[0].updated_at
            ),
            ("a", WITHDRAWN, NOW)
        );
    }

    #[test]
    fn a_withdrawn_link_that_the_rules_give_again_is_written_again() {
        let held = HashMap::from([(pair("a", "b"), link_row("a", "b", WITHDRAWN, "[]"))]);
        let again = desired(vec![(pair("a", "b"), found(None))]);
        let rows = changes("acme", &again, &held, NOW);
        assert_eq!(rows[0].direction, "none");
    }

    #[test]
    fn the_cohort_tries_each_pair_once_and_every_link_it_holds() {
        let pool = vec![
            incident("a", "checkout", 10),
            incident("b", "payments", 20),
            incident("z", "db", 30),
            {
                let mut closed = incident("closed", "ledger", 400);
                closed.unresolved = false;
                closed.resolved_at = Some(NOW - 300 * MIN);
                closed
            },
        ];
        let cohort = vec!["a".to_string(), "b".to_string()];
        let stored = vec![
            link_row("a", "closed", "none", "[]"),
            link_row("a", "z", WITHDRAWN, "[]"),
        ];
        let pairs = tried_pairs(&cohort, &pool, &stored, NOW);
        let want: BTreeSet<Pair> = [
            pair("a", "b"),
            pair("a", "z"),
            pair("b", "z"),
            pair("a", "closed"),
        ]
        .into();
        assert_eq!(pairs, want);
    }

    #[test]
    fn rows_are_read_once_per_incident() {
        let row = |id: &str| IncidentSummary {
            id: id.to_string(),
            status: "open".to_string(),
            severity: "P2".to_string(),
            title: None,
            group_values: serde_json::json!({"service": "s"}),
            first_alert_at: 1,
            last_alert_at: 2,
            resolved_at: None,
        };
        let pool = distinct(vec![row("a"), row("b"), row("a")]);
        assert_eq!(
            pool.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(),
            ["a", "b"]
        );
    }

    #[tokio::test]
    async fn a_row_whose_publish_fails_is_not_written() {
        let rows = vec![
            link_row("a", "b", "a_to_b", "[]"),
            link_row("c", "d", "none", "[]"),
        ];
        let put = std::sync::Mutex::new(Vec::new());
        let written = write_published(
            rows,
            async |row| {
                anyhow::ensure!(row.incident_a != "a", "queue down");
                Ok(())
            },
            async |row| {
                put.lock().unwrap().push(row.incident_a);
                Ok(true)
            },
        )
        .await
        .unwrap();
        assert_eq!(
            (written, put.into_inner().unwrap()),
            (1, vec!["c".to_string()])
        );
    }

    #[tokio::test]
    async fn a_row_that_publishes_is_written() {
        let put = std::sync::Mutex::new(0);
        let written = write_published(
            vec![link_row("a", "b", "none", "[]")],
            async |_| Ok(()),
            async |_| {
                *put.lock().unwrap() += 1;
                Ok(true)
            },
        )
        .await
        .unwrap();
        assert_eq!((written, put.into_inner().unwrap()), (1, 1));
    }

    #[test]
    fn an_org_pending_deletion_is_not_enumerated() {
        let orgs = ["acme", "doomed", "other"].map(String::from).to_vec();
        let kept = unblocked(orgs, |org| org == "doomed");
        assert_eq!(kept, ["acme", "other"]);
    }

    #[tokio::test]
    async fn a_region_outside_the_claim_does_not_list_orgs() {
        let listed = std::sync::atomic::AtomicBool::new(false);
        let list = async || {
            listed.store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(vec!["acme".to_string()])
        };
        run_pass(|| async { false }, list).await.unwrap();
        assert!(!listed.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[tokio::test]
    async fn a_row_older_than_the_stored_one_is_not_counted_as_written() {
        let written = write_published(
            vec![link_row("a", "b", "none", "[]")],
            async |_| Ok(()),
            async |_| Ok(false),
        )
        .await
        .unwrap();
        assert_eq!(written, 0);
    }

    #[tokio::test]
    async fn an_org_another_node_ran_in_this_interval_is_skipped() {
        std::fs::create_dir_all(&config::get_config().common.data_db_dir).unwrap();
        infra::db::get_db().await.create_table().await.unwrap();
        let org = format!("links-once-{}", config::utils::time::now_micros());
        let ran = || async { Ok(Summary::default()) };
        let interval = LINK_INTERVAL_SECS as i64 * 1_000_000;
        let first = once_per_interval(&org, NOW, &ran).await.unwrap();
        let later = once_per_interval(&org, NOW + interval - 1, &ran)
            .await
            .unwrap();
        let next = once_per_interval(&org, NOW + interval, &ran).await.unwrap();
        assert_eq!(
            (first, later, next),
            (
                Ran::Done(Summary::default()),
                Ran::Recent,
                Ran::Done(Summary::default())
            )
        );
    }

    #[tokio::test]
    async fn a_node_whose_region_lost_the_claim_under_the_lock_does_not_run() {
        let lost = || async { false };
        let ran = run_org_locked("acme", NOW, &lost).await.unwrap();
        assert_eq!(ran, Ran::ClaimMoved);
    }
}
