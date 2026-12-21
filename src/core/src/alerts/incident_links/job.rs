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
    sync::Arc,
};

use config::meta::{
    feature::Feature,
    service_graph::slices::{EdgeSlices, Grid},
    stream::StreamType,
};
use infra::{
    dist_lock::{self, TryLock},
    table::{
        alert_incident_links::{self, IncidentSummary},
        entity::alert_incident_links as link_rows,
    },
};
use o2_enterprise::enterprise::{
    alerts::{
        incident_links::{
            EVIDENCE_PAD, FOUR_HOURS, LinkIncident, MICROS_PER_MINUTE, RESOLVED_GRACE,
            linker::PairLink,
            pass::{
                Judging, Pair, Tried, changes, distinct, judgeable, latest_onset, link_pairs,
                linked_to, place_services, prescreen, read_grid, settle_targets, slices_fill,
                split_pairs, tried_pairs,
            },
        },
        incident_map::{
            fabric_layer::FabricFacts,
            nodes::{Kinds, TypedEdge, place_fabric, resolve_nodes},
            reads::{
                Allowed, Anchored, Budget, FIRING_LABEL_SETS_MAX, IncidentLabels, ReadScope,
                Reader, Rows, STREAMS_IN_FLIGHT, Windows,
            },
        },
        incident_membership::evidence::{GraphEdge, GroupFields},
    },
    super_cluster::queue::{IncidentLinkMessage, incident_link},
};
use promql_service::search::CallerKind;
use tokio::sync::Semaphore;

use super::read_anchors;
use crate::{
    alerts::membership_provider::typed_edges_fetched,
    traces::service_graph::v4::{
        self,
        read::{Fetched, ReadBudget},
    },
};

/// An incident is linked in the passes of its first hour.
const COHORT_WINDOW: i64 = 60 * MICROS_PER_MINUTE;
const COHORT_MAX: u64 = 200;
/// Candidates open up to four hours before the oldest of the cohort.
const CANDIDATE_LOOKBACK: i64 = FOUR_HOURS;
/// The pass interval; each org runs at most once in it across all scheduler nodes.
pub const LINK_INTERVAL_SECS: u64 = 300;
const LAST_PASS_PREFIX: &str = "/incident_links/last_pass/";
/// Bounds the pass's slice read, and its timeout the 24-hour typed graph read; past a limit the
/// pass fails and its stored links stay as they are.
const SLICE_READ: ReadBudget = ReadBudget {
    max_series: 3_000,
    timeout_secs: 30,
};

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

/// The pairs a pass can judge, the node names to read for them, and the names a metrics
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
    let rows = distinct(rows);
    let mut pool: Vec<LinkIncident> = rows.iter().map(LinkIncident::new).collect();
    if pool.len() < 2 {
        return Ok(Summary::default());
    }
    let graph = typed_edges_fetched(org, (now, CallerKind::Background), SLICE_READ.timeout_secs);
    let graph = whole(graph.await?, "graph")?;
    let anchors = async |ids: Vec<String>, proves: bool| {
        let labels = labels_of(&rows, &ids);
        read_anchored(org, now, &labels, proves).await
    };
    let slices = async |grid: Grid, services: Vec<String>| {
        let filter = v4::read::ReadFilter::default();
        v4::read::fetch_edge_slices(org, &filter, &services, grid, SLICE_READ).await
    };
    let (pairs, desired) = desired_links(
        (org, now),
        (&mut pool, &rows),
        (&cohort_ids, &stored),
        (graph, (&anchors, &slices)),
    )
    .await?;
    if pairs == 0 {
        return Ok(Summary::default());
    }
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
    Ok(Summary { pairs, written })
}

/// The link each pair the pass can judge should have, or none; the pairs it counts. A pair with an
/// unresolved incident is left out, so its stored link stays.
async fn desired_links<A, AF, S, SF>(
    (org, now): (&str, i64),
    (pool, rows): (&mut [LinkIncident], &[IncidentSummary]),
    (cohort_ids, stored): (&[String], &[link_rows::Model]),
    (graph, (read_anchored, fetch_slices)): (Vec<TypedEdge>, (&A, &S)),
) -> anyhow::Result<(usize, BTreeMap<Pair, Option<PairLink>>)>
where
    A: Fn(Vec<String>, bool) -> AF,
    AF: Future<Output = Anchored>,
    S: Fn(Grid, Vec<String>) -> SF,
    SF: Future<Output = anyhow::Result<Fetched<EdgeSlices>>>,
{
    let linked = linked_to(cohort_ids, stored);
    let kinds = Kinds::of(&graph);
    let (unresolved, fabric) =
        place_pool((&mut *pool, rows), (&linked, &kinds), read_anchored).await;
    let pairs = judgeable(
        tried_pairs(cohort_ids, pool, stored, now),
        pool,
        &unresolved,
    );
    if pairs.is_empty() {
        return Ok((0, BTreeMap::new()));
    }
    let newest = latest_onset(pool, cohort_ids);
    let hub_edges: Vec<GraphEdge> = graph.into_iter().map(|t| t.edge).collect();
    let desired = judge(
        (org, pool),
        &pairs,
        (newest, now),
        (hub_edges, &fabric, fetch_slices),
    )
    .await?;
    Ok((pairs.len(), desired))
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

/// Judges each pair: the graph's call edges for those whose incidents both name graph nodes,
/// the fabric's cables for those on the fabric, and both pooled for those that are both.
async fn judge<S, SF>(
    (org, pool): (&str, &[LinkIncident]),
    pairs: &BTreeSet<Pair>,
    (latest_cohort_onset, now): (i64, i64),
    (hub_edges, fabric, fetch_slices): (Vec<GraphEdge>, &FabricFacts, &S),
) -> anyhow::Result<BTreeMap<Pair, Option<PairLink>>>
where
    S: Fn(Grid, Vec<String>) -> SF,
    SF: Future<Output = anyhow::Result<Fetched<EdgeSlices>>>,
{
    let (mut desired, live) = prescreen(pairs.clone(), pool);
    let (graph_pairs, fabric_pairs) = split_pairs(live, pool);
    let by_id: HashMap<&str, &LinkIncident> = pool.iter().map(|i| (i.id.as_str(), i)).collect();
    let Askable {
        known,
        services,
        skipped,
    } = askable(&graph_pairs, &by_id);
    if !skipped.is_empty() {
        log::warn!("[INCIDENT_LINKS] {org}: services {skipped:?} cannot be named in a query");
    }
    let end = now.min(latest_cohort_onset + EVIDENCE_PAD);
    let slices = match read_grid(&known, end) {
        Some(grid) => Some(whole(fetch_slices(grid, services).await?, "edge slice")?),
        None => None,
    };
    let on_fabric: Vec<Tried<'_>> = fabric_pairs
        .iter()
        .filter_map(|pair| {
            Some((
                pair,
                *by_id.get(pair.0.as_str())?,
                *by_id.get(pair.1.as_str())?,
            ))
        })
        .collect();
    let judging = Judging {
        slices,
        hub_edges,
        fabric,
    };
    desired.extend(link_pairs((known, on_fabric), judging));
    Ok(desired)
}

/// Sets each incident's nodes: a service the graph holds, else the dependencies its firings'
/// addresses reached, and the devices and hosts its firings name. Returns the ones it could not
/// resolve, whose pairs stay as they are, and what the fabric reads found.
async fn place_pool<R, RF>(
    (pool, rows): (&mut [LinkIncident], &[IncidentSummary]),
    (linked, kinds): (&HashSet<String>, &Kinds),
    read_anchored: &R,
) -> (HashSet<String>, FabricFacts)
where
    R: Fn(Vec<String>, bool) -> RF,
    RF: Future<Output = Anchored>,
{
    let targets = place_services(pool, linked, kinds);
    if targets.is_empty() {
        return (
            settle_targets(pool, &targets, HashMap::new(), Default::default()),
            FabricFacts::default(),
        );
    }
    let ids: Vec<String> = rows
        .iter()
        .filter(|r| targets.contains(&r.id))
        .map(|r| r.id.clone())
        .collect();
    let mut anchored = read_anchored(ids, kinds.can_prove()).await;
    let found = match kinds.can_prove() {
        true => resolve_nodes(&anchored.facts, kinds),
        false => HashMap::new(),
    };
    let places = place_fabric(&anchored.facts);
    let unresolved = settle_targets(pool, &targets, found, places);
    (unresolved, std::mem::take(&mut anchored.facts.fabric))
}

/// The labels of the rows named by `ids`.
fn labels_of<'a>(rows: &'a [IncidentSummary], ids: &[String]) -> Vec<IncidentLabels<'a>> {
    rows.iter()
        .filter(|r| ids.contains(&r.id))
        .map(|r| IncidentLabels {
            id: &r.id,
            group_values: &r.group_values,
            opened_at: r.first_alert_at,
        })
        .collect()
}

/// What the reads find of `labels`' incidents: their firing labels, the callers' addresses over
/// the hour before the pass when the graph can prove a node, and the fabric over six hours.
async fn read_anchored(
    org: &str,
    now: i64,
    labels: &[IncidentLabels<'_>],
    graph_proves: bool,
) -> Anchored {
    let placeholder = &config::get_config().common.dashboard_placeholder;
    let streams: Vec<String> = crate::db::schema::list_streams_from_cache(org, StreamType::Traces)
        .await
        .into_iter()
        .filter(|stream| stream != placeholder)
        .collect();
    let budget = Budget::default();
    let scope = ReadScope {
        org,
        trace_streams: &streams,
        windows: Windows::trailing_hour(now),
        allowed: Allowed {
            traces: graph_proves
                && o2_enterprise::enterprise::license::check_features(&[Feature::Traces]),
            host_metrics: false,
            kubernetes: false,
            flows: false,
            fabric: o2_enterprise::enterprise::license::check_features(&[Feature::Metrics]),
        },
        budget: &budget,
        limiter: &Semaphore::new(STREAMS_IN_FLIGHT),
        rows: &Rows::default(),
        subject: None,
        reader: Reader::Linker,
    };
    let groups = crate::db::system_settings::get_semantic_field_groups(org).await;
    let fields = Arc::new(GroupFields::new(&groups));
    let health = scope.windows.health;
    let firings = async |ids: Vec<String>| {
        let read =
            infra::table::alert_incidents::firing_labels(&ids, None, health, FIRING_LABEL_SETS_MAX);
        read.await.map_err(|e| e.to_string())
    };
    read_anchors(&scope, labels, (true, &fields), firings).await
}

fn askable<'a>(pairs: &'a BTreeSet<Pair>, by_id: &HashMap<&str, &'a LinkIncident>) -> Askable<'a> {
    let mut skipped = BTreeSet::new();
    let mut services = BTreeSet::new();
    let mut known = Vec::new();
    for pair in pairs {
        let (Some(x), Some(y)) = (by_id.get(pair.0.as_str()), by_id.get(pair.1.as_str())) else {
            continue;
        };
        let named: Vec<&str> = x.names_with(y).into_iter().chain(y.names_with(x)).collect();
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

/// A partial read fails the pass, so the org's stored verdicts stay as they are.
fn whole<T>(fetched: Fetched<T>, what: &str) -> anyhow::Result<T> {
    anyhow::ensure!(
        fetched.warnings.is_empty(),
        "the {what} read may be partial: {:?}",
        fetched.warnings
    );
    Ok(fetched.value)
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
    use std::sync::Mutex;

    use config::meta::{
        alerts::incident_links::LinkPathKind,
        promql::value::{InstantValue, Label, Labels, RangeValue, Sample},
    };
    use infra::table::alert_incidents::{FiringEvidence, FiringLabels, IncidentFirings};
    use o2_enterprise::enterprise::alerts::{
        incident_links::{Basis, LinkNode},
        incident_map::{
            fabric_reads::{Seeds, linker_window},
            reads::{FabricLookup, read_named},
        },
        incident_membership::evidence::GraphEdge,
    };

    use super::*;
    use crate::alerts::incident_links::fabric_reads::{read_fabric_first, read_fabric_rest};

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
            nodes: vec![LinkNode::held(service)],
            fabric: vec![],
            basis: Basis::Service,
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

    fn pair(a: &str, b: &str) -> Pair {
        (a.to_string(), b.to_string())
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

    #[test]
    fn the_read_list_holds_only_the_names_the_pair_can_use() {
        use o2_enterprise::enterprise::alerts::incident_links::NodeProof;
        let proof = |calls: (i64, i64)| NodeProof {
            stream: "default".to_string(),
            calls,
        };
        let node = |name: &str, calls: (i64, i64)| LinkNode {
            name: name.to_string(),
            proofs: vec![proof(calls)],
        };
        let mut disk = incident("disk", "x", 20);
        disk.service = None;
        disk.nodes = vec![
            node("orders", (NOW - 55 * MIN, NOW - 10 * MIN)),
            node("late", (NOW - 5 * MIN, NOW)),
        ];
        disk.basis = Basis::Firings;
        let pool = [disk, incident("checkout", "checkout", 30)];
        let by_id: HashMap<&str, &LinkIncident> = pool.iter().map(|i| (i.id.as_str(), i)).collect();
        let pairs = BTreeSet::from([pair("checkout", "disk")]);
        let found = askable(&pairs, &by_id);
        assert_eq!(found.services, ["checkout", "orders"]);
    }

    #[tokio::test]
    async fn a_pair_in_two_places_is_settled_as_no_link_with_no_read_and_no_names_asked() {
        let mut stage = incident("stage", "ledger", 40);
        stage.environment = Some("stage".to_string());
        let mut prod = incident("prod", "bad\tname", 30);
        prod.environment = Some("prod".to_string());
        let pool = [stage, prod];
        let pairs = BTreeSet::from([pair("prod", "stage")]);
        let fetch = async |_: Grid, _: Vec<String>| -> anyhow::Result<Fetched<EdgeSlices>> {
            anyhow::bail!("no slice is read for a pair in two places")
        };
        let facts = FabricFacts::default();
        let desired = judge(
            ("acme", &pool),
            &pairs,
            (NOW, NOW),
            (vec![], &facts, &fetch),
        )
        .await
        .unwrap();
        assert_eq!(desired, BTreeMap::from([(pair("prod", "stage"), None)]));
        let by_id: HashMap<&str, &LinkIncident> = pool.iter().map(|i| (i.id.as_str(), i)).collect();
        let (_, live) = prescreen(pairs, &pool);
        assert!(askable(&live, &by_id).services.is_empty());
    }

    fn summary(id: &str, ago_min: i64) -> IncidentSummary {
        IncidentSummary {
            id: id.to_string(),
            status: "open".to_string(),
            severity: "P2".to_string(),
            title: None,
            group_values: serde_json::json!({}),
            first_alert_at: NOW - ago_min * MIN,
            last_alert_at: NOW,
            resolved_at: None,
        }
    }

    fn typed(client: &str, server: &str) -> TypedEdge {
        TypedEdge {
            edge: GraphEdge {
                env: String::new(),
                stream: "default".to_string(),
                client: client.to_string(),
                server: server.to_string(),
            },
            client_type: String::new(),
            connection_type: String::new(),
        }
    }

    #[tokio::test]
    async fn a_graph_with_no_dependency_edge_reads_no_addresses_and_leaves_an_unnamed_target_unresolved()
     {
        let row = summary("disk", 20);
        let mut pool = vec![
            LinkIncident::new(&row),
            incident("checkout", "checkout", 30),
        ];
        let kinds = Kinds::of(&[typed("checkout", "billing")]);
        let proves = Mutex::new(Vec::new());
        let read = async |_: Vec<String>, graph_proves: bool| {
            proves.lock().unwrap().push(graph_proves);
            Anchored::default()
        };
        let (unresolved, _) = place_pool(
            (&mut pool, std::slice::from_ref(&row)),
            (&HashSet::new(), &kinds),
            &read,
        )
        .await;
        assert_eq!(unresolved, HashSet::from(["disk".to_string()]));
        assert_eq!(*proves.lock().unwrap(), [false]);
    }

    fn labelled(pairs: &[(&str, &str)]) -> Labels {
        pairs
            .iter()
            .map(|(k, v)| Arc::new(Label::new(*k, *v)))
            .collect()
    }

    fn instant_of(pairs: &[(&str, &str)]) -> InstantValue {
        InstantValue {
            labels: labelled(pairs),
            sample: Sample::new(NOW, 1.0),
        }
    }

    const SPINE: [(&str, &str); 3] = [
        ("chassis_id", "bb:1"),
        ("hostname", "spine-1"),
        ("source", "10.0.1.1"),
    ];
    const LEAF_1: [(&str, &str); 3] = [
        ("chassis_id", "aa:1"),
        ("hostname", "leaf-1"),
        ("source", "10.0.0.1"),
    ];
    const LEAF_2: [(&str, &str); 3] = [
        ("chassis_id", "aa:2"),
        ("hostname", "leaf-2"),
        ("source", "10.0.0.2"),
    ];

    fn port(device: &[(&str, &str); 3], name: &str, far: &str) -> Vec<(String, String)> {
        let mut pairs: Vec<(String, String)> = device
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        pairs.push(("name".to_string(), name.to_string()));
        pairs.push(("neighbor_system_name".to_string(), far.to_string()));
        pairs
    }

    fn port_labels(pairs: &[(String, String)]) -> Labels {
        pairs
            .iter()
            .map(|(k, v)| Arc::new(Label::new(k.as_str(), v.as_str())))
            .collect()
    }

    /// F1 and F2 over a spine and two leaves whose ports to it went down 40 minutes before the
    /// pass for eight minutes; `faults_read` says whether F2's reads answer.
    async fn fabric_of_dead_spine(faults_read: bool) -> (FabricFacts, Vec<&'static str>) {
        let ports = [
            port(&LEAF_1, "e1", "spine-1"),
            port(&LEAF_2, "e2", "spine-1"),
            port(&SPINE, "p1", "leaf-1"),
            port(&SPINE, "p2", "leaf-2"),
        ];
        let instant = |query: String, _: i64| {
            let wiring = query.contains("neighbor_")
                && query.contains("count by (chassis_id, hostname, source, name");
            let found = match (query.contains("min_over_time"), wiring) {
                (true, _) => vec![],
                (false, true) => ports.iter().map(|p| instant_row(p)).collect(),
                (false, false) => [&SPINE, &LEAF_1, &LEAF_2]
                    .iter()
                    .map(|d| instant_of(&d[..]))
                    .collect(),
            };
            std::future::ready(Ok::<_, String>(found))
        };
        let range = |_: String, (from, to, _): (i64, i64, i64)| {
            if !faults_read {
                return std::future::ready(Err("boom".to_string()));
            }
            let at: Vec<(i64, f64)> = (0..9)
                .map(|n| NOW - 40 * MIN + n * MIN)
                .filter(|step| (from..=to).contains(step))
                .map(|step| (step, (step / 1_000_000) as f64))
                .collect();
            let series = |p: &[(String, String)]| RangeValue {
                labels: port_labels(p),
                samples: at.iter().map(|(t, v)| Sample::new(*t, *v)).collect(),
                exemplars: None,
                time_window: None,
            };
            std::future::ready(Ok::<_, String>(vec![series(&ports[0]), series(&ports[1])]))
        };
        let lookup = FabricLookup {
            seeds: Seeds {
                values: ["spine-1", "leaf-1", "leaf-2"].map(String::from).to_vec(),
                cut: false,
            },
            window: linker_window(NOW),
        };
        let first = read_fabric_first(&instant, &lookup).await;
        read_fabric_rest((&instant, &range), &lookup, first).await
    }

    fn instant_row(pairs: &[(String, String)]) -> InstantValue {
        InstantValue {
            labels: port_labels(pairs),
            sample: Sample::new(NOW, 1.0),
        }
    }

    /// What the reads give for the incidents they are asked about: each with the devices its
    /// firings name, and whether one of them was cut; the fabric facts are those of
    /// [fabric_of_dead_spine].
    async fn anchored_on(named: &[(&str, &[&str], bool)], faults_read: bool) -> Anchored {
        let firings = |ids: Vec<String>| {
            let read = ids
                .iter()
                .filter_map(|id| named.iter().find(|(n, ..)| n == id))
                .map(|(id, devices, cut)| {
                    let sets: Vec<FiringLabels> = devices
                        .iter()
                        .map(|device| FiringLabels {
                            incident_id: id.to_string(),
                            fired_at: NOW - 25 * MIN,
                            labels: Some(serde_json::json!({ "hostname": device }).to_string()),
                        })
                        .collect();
                    let total = sets.len();
                    let firings = IncidentFirings {
                        sets,
                        total,
                        fabric_cut: *cut,
                    };
                    (id.to_string(), firings)
                })
                .collect();
            std::future::ready(Ok(FiringEvidence {
                read,
                ..Default::default()
            }))
        };
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = ReadScope {
            org: "acme",
            trace_streams: &[],
            windows: Windows::trailing_hour(NOW),
            allowed: Allowed {
                traces: false,
                host_metrics: false,
                kubernetes: false,
                flows: false,
                fabric: true,
            },
            budget: &budget,
            limiter: &limiter,
            rows: &rows,
            subject: None,
            reader: Reader::Linker,
        };
        let values = serde_json::json!({});
        let incidents: Vec<IncidentLabels> = named
            .iter()
            .map(|(id, ..)| IncidentLabels {
                id,
                group_values: &values,
                opened_at: NOW - 30 * MIN,
            })
            .collect();
        let groups = o2_enterprise::enterprise::common::semantic_config::load_defaults_from_file();
        let fields = Arc::new(GroupFields::new(&groups));
        let mut found = Anchored::default();
        read_named(&scope, &incidents, (true, &fields), firings, &mut found).await;
        let (fabric, notes) = fabric_of_dead_spine(faults_read).await;
        found.facts.fabric = fabric;
        found.notes.extend(notes.into_iter().map(String::from));
        found
    }

    fn ids(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|id| id.to_string()).collect()
    }

    type Asked = Mutex<Vec<Vec<String>>>;

    fn slices_of(grid: Grid, calls: &[(&str, &str)]) -> Fetched<EdgeSlices> {
        use config::meta::service_graph::slices::{EdgeKey, EdgeSeries};
        let series = |(client, server): &(&str, &str)| EdgeSeries {
            key: EdgeKey {
                trace_stream: "default".to_string(),
                agent_env: String::new(),
                client: client.to_string(),
                server: server.to_string(),
            },
            calls: vec![100.0; grid.len],
        };
        Fetched {
            value: EdgeSlices {
                grid,
                calls: calls.iter().map(series).collect(),
                failed: vec![],
                entries: vec![],
            },
            warnings: vec![],
        }
    }

    #[tokio::test]
    async fn a_pass_over_an_empty_graph_places_fabric_targets_and_links_them_with_no_slice_read() {
        let rows = [summary("s-inc", 30), summary("p-inc", 28)];
        let mut pool: Vec<LinkIncident> = rows.iter().map(LinkIncident::new).collect();
        let found = anchored_on(
            &[
                ("s-inc", &["spine-1"], false),
                ("p-inc", &["leaf-1", "leaf-2"], false),
            ],
            true,
        );
        let found = found.await;
        let anchors = Mutex::new(Some(found));
        let proves = Mutex::new(Vec::new());
        let read = async |_: Vec<String>, graph_proves: bool| {
            proves.lock().unwrap().push(graph_proves);
            anchors.lock().unwrap().take().unwrap()
        };
        let asked = Asked::default();
        let fetch = async |grid: Grid, services: Vec<String>| {
            asked.lock().unwrap().push(services);
            Ok(slices_of(grid, &[]))
        };
        let (pairs, desired) = desired_links(
            ("acme", NOW),
            (&mut pool, &rows),
            (&ids(&["s-inc", "p-inc"]), &[]),
            (vec![], (&read, &fetch)),
        )
        .await
        .unwrap();
        assert_eq!(pairs, 1);
        assert!(asked.lock().unwrap().is_empty(), "no slice read is issued");
        assert_eq!(*proves.lock().unwrap(), [false]);
        let link = desired[&pair("p-inc", "s-inc")]
            .as_ref()
            .expect("a cable link");
        assert_eq!(link.cause.as_deref(), Some("s-inc"));
        assert_eq!(link.path.len(), 2);
        assert!(
            link.path
                .iter()
                .all(|e| e.anchored && e.trace_stream.is_empty())
        );
    }

    fn on_fabric_and_graph(id: &str, service: &str, fabric: &[&str], ago: i64) -> LinkIncident {
        LinkIncident {
            service: None,
            fabric: fabric.iter().map(|n| n.to_string()).collect(),
            basis: Basis::Firings,
            ..incident(id, service, ago)
        }
    }

    #[tokio::test]
    async fn a_pool_of_a_call_pair_a_fabric_pair_and_a_mixed_pair_reads_slices_for_the_graph_pairs_only()
     {
        let rows = [summary("s-inc", 30), summary("p-inc", 28)];
        let mut pool: Vec<LinkIncident> = rows.iter().map(LinkIncident::new).collect();
        pool.extend([
            incident("a-inc", "a", 30),
            incident("b-inc", "b", 20),
            on_fabric_and_graph("m1", "checkout", &["net:bb:1"], 30),
            on_fabric_and_graph("m2", "payments", &["net:aa:1", "net:aa:2"], 20),
        ]);
        let everyone = ids(&["s-inc", "p-inc", "a-inc", "b-inc", "m1", "m2"]);
        let found = anchored_on(
            &[
                ("s-inc", &["spine-1"], false),
                ("p-inc", &["leaf-1", "leaf-2"], false),
            ],
            true,
        );
        let anchors = Mutex::new(Some(found.await));
        let read = async |_: Vec<String>, _: bool| anchors.lock().unwrap().take().unwrap();
        let asked = Asked::default();
        let fetch = async |grid: Grid, services: Vec<String>| {
            asked.lock().unwrap().push(services);
            Ok(slices_of(grid, &[("a", "b"), ("checkout", "payments")]))
        };
        let graph = vec![typed("a", "b"), typed("checkout", "payments")];
        let (_, desired) = desired_links(
            ("acme", NOW),
            (&mut pool, &rows),
            (&everyone, &[]),
            (graph, (&read, &fetch)),
        )
        .await
        .unwrap();
        let asked = asked.lock().unwrap();
        assert_eq!(asked.len(), 1, "one slice read");
        assert_eq!(asked[0], ["a", "b", "checkout", "payments"]);
        let kinds = |link: &PairLink| link.path.iter().map(|e| e.kind).collect::<Vec<_>>();
        let by_cables = desired[&pair("p-inc", "s-inc")].as_ref().unwrap();
        assert_eq!(by_cables.cause.as_deref(), Some("s-inc"));
        let by_calls = desired[&pair("a-inc", "b-inc")].as_ref().unwrap();
        assert!(kinds(by_calls).iter().all(|k| *k == LinkPathKind::Call));
        let mixed = desired[&pair("m1", "m2")].as_ref().unwrap();
        assert_eq!(mixed.cause.as_deref(), Some("m1"));
        assert!(kinds(mixed).contains(&LinkPathKind::Call));
        assert!(kinds(mixed).contains(&LinkPathKind::Cable));
        assert_eq!(desired[&pair("a-inc", "s-inc")], None);
    }

    /// The stored link between the two targets, and what a pass writes for it.
    async fn written_for_stored_link(found: Anchored) -> (usize, Vec<link_rows::Model>) {
        let rows = [summary("s-inc", 30), summary("p-inc", 28)];
        let mut pool: Vec<LinkIncident> = rows.iter().map(LinkIncident::new).collect();
        let stored = vec![link_row("p-inc", "s-inc", "b_to_a", "[]")];
        let anchors = Mutex::new(Some(found));
        let read = async |_: Vec<String>, _: bool| anchors.lock().unwrap().take().unwrap();
        let fetch = async |_: Grid, _: Vec<String>| -> anyhow::Result<Fetched<EdgeSlices>> {
            anyhow::bail!("no slice is read for a fabric pair")
        };
        let (pairs, desired) = desired_links(
            ("acme", NOW),
            (&mut pool, &rows),
            (&ids(&["s-inc", "p-inc"]), &stored),
            (vec![], (&read, &fetch)),
        )
        .await
        .unwrap();
        let held = stored
            .into_iter()
            .map(|l| ((l.incident_a.clone(), l.incident_b.clone()), l))
            .collect();
        (pairs, changes("acme", &desired, &held, NOW))
    }

    #[tokio::test]
    async fn a_failed_fault_read_keeps_the_stored_links_of_its_targets() {
        let found = anchored_on(
            &[
                ("s-inc", &["spine-1"], false),
                ("p-inc", &["leaf-1"], false),
            ],
            false,
        )
        .await;
        assert!(!found.facts.fabric.complete);
        assert_eq!(found.notes, ["infra:fabric_partial"]);
        let (pairs, written) = written_for_stored_link(found).await;
        assert_eq!((pairs, written.len()), (0, 0));
    }

    #[tokio::test]
    async fn an_incident_with_a_cut_firing_keeps_its_stored_links() {
        let found = anchored_on(
            &[("s-inc", &["spine-1"], false), ("p-inc", &["leaf-1"], true)],
            true,
        )
        .await;
        assert!(found.facts.fabric.complete);
        let (pairs, written) = written_for_stored_link(found).await;
        assert_eq!((pairs, written.len()), (0, 0));
    }

    #[tokio::test]
    async fn a_whole_read_that_finds_the_pair_unlinked_withdraws_its_stored_link() {
        let found = anchored_on(
            &[
                ("s-inc", &["spine-1"], false),
                ("p-inc", &["leaf-1", "leaf-2"], false),
            ],
            true,
        );
        let mut found = found.await;
        found.facts.fabric.health.cables.clear();
        let (pairs, written) = written_for_stored_link(found).await;
        assert_eq!(pairs, 1);
        assert_eq!(written.len(), 1);
        assert_eq!(written[0].direction, "withdrawn");
    }
}
