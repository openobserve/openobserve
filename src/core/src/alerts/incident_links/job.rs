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

use config::meta::{feature::Feature, stream::StreamType};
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
            EVIDENCE_PAD, FOUR_HOURS, LinkIncident, LinkNode, MICROS_PER_MINUTE, RESOLVED_GRACE,
            linker::PairLink,
            pass::{
                Pair, changes, distinct, judgeable, latest_onset, link_pairs, linked_to,
                place_services, prescreen, read_grid, settle_targets, slices_fill, tried_pairs,
            },
        },
        incident_map::{
            nodes::{Kinds, resolve_nodes},
            reads::{
                Allowed, Budget, FIRING_LABEL_SETS_MAX, IncidentLabels, ReadScope, Reader, Rows,
                STREAMS_IN_FLIGHT, Windows,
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
    let linked = linked_to(&cohort_ids, &stored);
    let unresolved = place_pool(org, now, (&mut pool, &rows), (&linked, &Kinds::of(&graph))).await;
    let pairs = judgeable(
        tried_pairs(&cohort_ids, &pool, &stored, now),
        &pool,
        &unresolved,
    );
    if pairs.is_empty() {
        return Ok(Summary::default());
    }
    let newest = latest_onset(&pool, &cohort_ids);
    let hub_edges: Vec<GraphEdge> = graph.into_iter().map(|t| t.edge).collect();
    let desired = judge(org, &pool, &pairs, (newest, now), hub_edges).await?;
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

/// Reads the calls of the nodes these pairs touch and judges each pair; `hub_edges` are the
/// edges of the 24-hour graph.
async fn judge(
    org: &str,
    pool: &[LinkIncident],
    pairs: &BTreeSet<Pair>,
    (latest_cohort_onset, now): (i64, i64),
    hub_edges: Vec<GraphEdge>,
) -> anyhow::Result<BTreeMap<Pair, Option<PairLink>>> {
    let (mut desired, pairs) = prescreen(pairs.clone(), pool);
    let by_id: HashMap<&str, &LinkIncident> = pool.iter().map(|i| (i.id.as_str(), i)).collect();
    let Askable {
        known,
        services,
        skipped,
    } = askable(&pairs, &by_id);
    if !skipped.is_empty() {
        log::warn!("[INCIDENT_LINKS] {org}: services {skipped:?} cannot be named in a query");
    }
    let end = now.min(latest_cohort_onset + EVIDENCE_PAD);
    let Some(grid) = read_grid(&known, end) else {
        return Ok(desired);
    };
    let filter = v4::read::ReadFilter::default();
    let slices = v4::read::fetch_edge_slices(org, &filter, &services, grid, SLICE_READ).await?;
    let slices = whole(slices, "edge slice")?;
    desired.extend(link_pairs(known, slices, hub_edges));
    Ok(desired)
}

/// Sets each incident's nodes: a service the graph holds, else the dependencies its firings'
/// addresses reached. Returns the ones it could not resolve, whose pairs stay as they are.
async fn place_pool(
    org: &str,
    now: i64,
    (pool, rows): (&mut [LinkIncident], &[IncidentSummary]),
    (linked, kinds): (&HashSet<String>, &Kinds),
) -> HashSet<String> {
    let targets = place_services(pool, linked, kinds);
    if targets.is_empty() || !kinds.can_prove() {
        return settle_targets(pool, &targets, HashMap::new());
    }
    let labels: Vec<IncidentLabels> = rows
        .iter()
        .filter(|r| targets.contains(&r.id))
        .map(|r| IncidentLabels {
            id: &r.id,
            group_values: &r.group_values,
            opened_at: r.first_alert_at,
        })
        .collect();
    let found = read_nodes(org, now, &labels, kinds).await;
    settle_targets(pool, &targets, found)
}

/// The nodes each of `labels`' incidents sits on, from its firing labels and the callers'
/// addresses over the hour before the pass; one it could not read whole has none.
async fn read_nodes(
    org: &str,
    now: i64,
    labels: &[IncidentLabels<'_>],
    kinds: &Kinds,
) -> HashMap<String, Vec<LinkNode>> {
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
            traces: o2_enterprise::enterprise::license::check_features(&[Feature::Traces]),
            host_metrics: false,
            kubernetes: false,
            flows: false,
            fabric: false,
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
    let anchored = read_anchors(&scope, labels, (true, &fields), firings).await;
    resolve_nodes(&anchored.facts, kinds)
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
    use o2_enterprise::enterprise::alerts::incident_links::Basis;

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
            nodes: vec![LinkNode::held(service)],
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
        let desired = judge("acme", &pool, &pairs, (NOW, NOW), vec![])
            .await
            .unwrap();
        assert_eq!(desired, BTreeMap::from([(pair("prod", "stage"), None)]));
        let by_id: HashMap<&str, &LinkIncident> = pool.iter().map(|i| (i.id.as_str(), i)).collect();
        let (_, live) = prescreen(pairs, &pool);
        assert!(askable(&live, &by_id).services.is_empty());
    }

    #[tokio::test]
    async fn a_graph_with_no_dependency_edge_leaves_every_target_unresolved_without_a_read() {
        use o2_enterprise::enterprise::alerts::incident_map::nodes::TypedEdge;
        let row = IncidentSummary {
            id: "disk".to_string(),
            status: "open".to_string(),
            severity: "P2".to_string(),
            title: None,
            group_values: serde_json::json!({}),
            first_alert_at: NOW - 20 * MIN,
            last_alert_at: NOW,
            resolved_at: None,
        };
        let mut pool = vec![
            LinkIncident::new(&row),
            incident("checkout", "checkout", 30),
        ];
        let edge = TypedEdge {
            edge: GraphEdge {
                env: String::new(),
                stream: "default".to_string(),
                client: "checkout".to_string(),
                server: "billing".to_string(),
            },
            client_type: String::new(),
            connection_type: String::new(),
        };
        let kinds = Kinds::of(&[edge]);
        let unresolved =
            place_pool("acme", NOW, (&mut pool, &[row]), (&HashSet::new(), &kinds)).await;
        assert_eq!(unresolved, HashSet::from(["disk".to_string()]));
    }
}
