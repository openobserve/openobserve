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

//! The Kubernetes reads of an incident's anchors (I3, I4, I6) and the flow read (I5): metric
//! queries under the read timeout, where the engine's warnings and a spent budget fail the read.

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    future::Future,
};

use config::meta::promql::value::{InstantValue, LabelsExt, RangeValue};
use futures::StreamExt;
use o2_enterprise::enterprise::alerts::incident_map::{
    flows::{FlowPair, Flows, parse_flows, q_flows},
    kube::{
        NodeKey, PodKey, UnhealthyNodes, UnhealthyPods, WorkloadKey, WorkloadName,
        parse_unhealthy_nodes, parse_unhealthy_pods, q_unhealthy_nodes, q_unhealthy_pods,
    },
    kube_facts::{
        KubeFacts, KubeFound, KubeReads, OwnerAsk, PodAsk, Siblings, flow_ends, kin_workloads,
        unread_details,
    },
    layer::AroundFacts,
    pods::{
        Backing, ENDPOINT_STEP_SECS, OwnerBy, Owners, PODS_MAX, PodSelector, Pods,
        backing_series_within_cap, endpoint_ips, parse_backings, parse_nodes, parse_owners,
        parse_pods, q_endpoint_addresses, q_endpoints_of, q_node_info, q_pod_info, q_pod_ips,
        q_pod_owners, q_pod_phase, q_replicaset_owners, q_service_info, q_services_by_ip,
        services_of,
    },
    reads::{
        KubeLookups, READ_TIMEOUT_SECS, Reached, ReadScope, ServiceLookup, settle_details,
        settle_health, settle_peers, settle_reached, within,
    },
};
use promql_service::search::CallerKind;

use super::reads::{complete, series_bytes, take};
use crate::traces::service_graph::v4::read::{instant_fetched, range_fetched};

/// A large map's health read has several parts, and all of them run on the same querier.
const HEALTH_READS_AT_ONCE: usize = 2;

/// The pods of the flows' ends and those behind the drawn dependencies, each read or not.
type Beside = (
    Option<Result<Owners, String>>,
    Option<Result<Reached, String>>,
);

/// What stage 2's first reads found: the named and member pods with those on the named nodes,
/// the named workloads' owners and members, and the named nodes.
struct First {
    pods: Pods,
    by_workload: Owners,
    members: BTreeSet<PodKey>,
    on_nodes: BTreeSet<PodKey>,
    nodes: HashSet<NodeKey>,
}

/// Stage 2's I4 and the reads around it: the pods' owners, the named pods' kin, the health of all
/// of them and the details of the kin found unhealthy.
struct Checked {
    owners: Result<Owners, String>,
    health: Result<UnhealthyPods, String>,
    asked: HashSet<(String, String)>,
    /// The kin's owners and the info of the unhealthy ones.
    siblings: (Result<Owners, String>, Result<Pods, String>),
}

pub(super) async fn read_unhealthy_nodes(scope: &ReadScope<'_>) -> Result<UnhealthyNodes, String> {
    let rows = instant(scope, &q_unhealthy_nodes(health_secs(scope))).await?;
    Ok(parse_unhealthy_nodes(&rows))
}

/// Stage 2's I3 and I4 for what the firings name: the named pods, workloads and nodes with their
/// owners and the Services they backed, and the health of those and of the named pods' kin.
pub(super) async fn read_found(
    scope: &ReadScope<'_>,
    kube: &KubeLookups,
    unhealthy_nodes: Result<UnhealthyNodes, String>,
) -> KubeReads {
    let run = |query| fetch(scope, query);
    let range = |query| fetch_range(scope, query);
    let (found, unhealthy_pods, checked) = read_found_with(scope, kube, (&run, &range)).await;
    KubeReads {
        unhealthy_pods,
        unhealthy_nodes,
        found,
        checked,
    }
}

pub(super) async fn read_drawn_owners(
    scope: &ReadScope<'_>,
    ask: &OwnerAsk,
) -> Result<Owners, String> {
    read_drawn_owners_with(scope, &|query| fetch(scope, query), ask).await
}

/// The pods of both ends of the flows, all of them for the health read; `None` without flows.
pub(super) async fn read_peers(
    scope: &ReadScope<'_>,
    flows: &BTreeSet<FlowPair>,
) -> Option<Result<Owners, String>> {
    if flows.is_empty() {
        return None;
    }
    let (ends, cut) = flow_ends(flows);
    let read = read_members(scope, &|query| fetch(scope, query), &ends).await;
    Some(read.map(|mut peers| {
        peers.complete &= !cut;
        peers
    }))
}

/// I4 for the pods the map can draw that stage 2 did not check, then the details of the
/// unhealthy ones no read has; a failed flow or address read leaves only its own pods out.
pub(super) async fn check_around(
    scope: &ReadScope<'_>,
    (before, facts): (&KubeFacts, &mut AroundFacts),
    (drawn, found): (&[String], Beside),
) {
    let run = |query| fetch(scope, query);
    check_around_with(scope, &run, (before, facts), (drawn, found)).await
}

pub(super) async fn read_behind(
    scope: &ReadScope<'_>,
    lookup: &ServiceLookup,
) -> Result<HashMap<PodKey, Vec<Backing>>, String> {
    let run = |query| fetch(scope, query);
    let range = |query| fetch_range(scope, query);
    read_behind_with(scope, (&run, &range), lookup).await
}

/// Stage 6: the pods the placement rows named that no earlier stage read.
pub(super) async fn read_fresh(scope: &ReadScope<'_>, fresh: &[PodKey]) -> Result<Pods, String> {
    let ask = PodAsk {
        pairs: fresh
            .iter()
            .map(|p| (p.namespace.clone(), p.name.clone()))
            .collect(),
        cut: false,
    };
    read_asked(scope, &|query| fetch(scope, query), &ask).await
}

/// Stage 7's I5: the workload pairs that exchanged bytes, narrowed to `workloads`.
pub(super) async fn read_flow_pairs(
    scope: &ReadScope<'_>,
    workloads: &[WorkloadKey],
) -> Result<Flows, String> {
    if !scope.allowed.flows {
        return Err("flows are not licensed, absent or unreadable".to_string());
    }
    if scope.budget.is_spent() {
        return Err("flow read past the read budget".to_string());
    }
    let query = q_flows(workloads, scope.windows.flow_secs)?;
    Ok(parse_flows(&instant(scope, &query).await?))
}

/// `run` and `range` make one read each and leave counting its rows against the budget to the
/// caller; the backings read beside the health read, which waits for the named pods' kin.
async fn read_found_with<I, Fut, R, RFut>(
    scope: &ReadScope<'_>,
    kube: &KubeLookups,
    (run, range): (&I, &R),
) -> (
    Result<KubeFound, String>,
    Result<UnhealthyPods, String>,
    HashSet<(String, String)>,
)
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
    R: Fn(String) -> RFut,
    RFut: Future<Output = Result<Vec<RangeValue>, String>>,
{
    let (first, owned) = match read_first(scope, kube, run).await {
        Ok(read) => read,
        Err(e) => {
            let ask = PodAsk::named_health(kube, &[]);
            let health = read_health_with(scope, run, &ask).await;
            return (Err(e), health, ask.pairs.into_iter().collect());
        }
    };
    let ips = ips_of(&first.pods);
    let (checked, backings) = tokio::join!(
        read_checked(scope, (kube, run), (&first, owned)),
        read_backings(scope, (run, range), &ips)
    );
    let more = match &checked.siblings.1 {
        Ok(pods) => read_backings(scope, (run, range), &ips_of(pods)).await,
        Err(_) => Ok(HashMap::new()),
    };
    let Checked {
        owners,
        health,
        asked,
        siblings: (kin, details),
    } = checked;
    let found = owners.map(|mut owners| {
        owners.complete &= first.by_workload.complete;
        owners.by_pod.extend(first.by_workload.by_pod);
        let mut found = KubeFound {
            pods: first.pods,
            owners,
            nodes: first.nodes,
            backings,
            siblings: Ok(true),
        };
        let siblings = Siblings {
            owners: kin,
            details,
            backings: more,
        };
        let none = UnhealthyPods::default();
        found.add_siblings(siblings, health.as_ref().unwrap_or(&none));
        found
    });
    (found, health, asked)
}

/// The named pods, workloads and nodes and the pods on those nodes, with the uncounted owner
/// rows of the named, member and node pods read beside their info.
async fn read_first<I, Fut>(
    scope: &ReadScope<'_>,
    kube: &KubeLookups,
    run: &I,
) -> Result<(First, Result<Vec<InstantValue>, String>), String>
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    let nodes: Vec<String> = kube.nodes.iter().map(|n| n.name.clone()).collect();
    let (by_workload, on_nodes, node_info) = tokio::join!(
        read_owners_of_workloads(scope, run, &kube.workloads),
        read_on_nodes(scope, run, &nodes),
        read_nodes(scope, run, &nodes)
    );
    let (by_workload, on_nodes, nodes) = (by_workload?, on_nodes?, node_info?);
    let members: BTreeSet<PodKey> = kube
        .workloads
        .iter()
        .flat_map(|w| by_workload.by_pod.iter().filter(|(p, o)| w.holds(p, o)))
        .map(|(pod, _)| pod.clone())
        .collect();
    let ask = PodAsk::of(kube, (&members, &on_nodes));
    let (asked, owned) = tokio::join!(
        read_asked(scope, run, &ask),
        read_pod_owner_rows(scope, run, (&ask, &on_nodes))
    );
    let mut pods = asked?;
    let on: BTreeSet<PodKey> = on_nodes.pods.keys().cloned().collect();
    pods.merge(on_nodes);
    let first = First {
        pods,
        by_workload,
        members,
        on_nodes: on,
        nodes,
    };
    Ok((first, owned))
}

/// The pods' owners, then the named pods' kin, then I4 for all of them, then the info of the kin
/// found unhealthy, which is all stage 2 reads of the kin.
async fn read_checked<I, Fut>(
    scope: &ReadScope<'_>,
    (kube, run): (&KubeLookups, &I),
    (first, owned): (&First, Result<Vec<InstantValue>, String>),
) -> Checked
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    let keys: Vec<PodKey> = first.pods.pods.keys().cloned().collect();
    let owners = read_owners_of_pods(scope, run, &keys, owned).await;
    let kin = match &owners {
        Ok(owners) => read_members(scope, run, &kin_workloads(kube, owners)).await,
        Err(e) => Err(e.clone()),
    };
    let known = |p: &PodKey| first.pods.pods.contains_key(p) || first.members.contains(p);
    let siblings: BTreeSet<PodKey> = (kin.iter())
        .flat_map(|k| k.by_pod.keys())
        .filter(|p| !known(p))
        .cloned()
        .collect();
    let ask = PodAsk::named_health(kube, &[&first.members, &first.on_nodes, &siblings]);
    let health = read_health_with(scope, run, &ask).await;
    let sick = (siblings.iter())
        .filter(|p| health.as_ref().is_ok_and(|h| h.pods.contains_key(*p)))
        .map(|p| (p.namespace.clone(), p.name.clone()));
    let sick = PodAsk {
        pairs: sick.collect(),
        cut: false,
    };
    let details = read_asked(scope, run, &sick).await;
    Checked {
        owners,
        health,
        asked: ask.pairs.into_iter().collect(),
        siblings: (kin, details),
    }
}

/// The owners of `ask`'s pods, then those of the workload pods it names.
async fn read_drawn_owners_with<I, Fut>(
    scope: &ReadScope<'_>,
    run: &I,
    ask: &OwnerAsk,
) -> Result<Owners, String>
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    let by_pod = async {
        let owned = read_owner_rows(scope, run, &ask.pods).await;
        read_owners_of_pods(scope, run, &ask.pods, owned).await
    };
    let (by_pod, members) = tokio::join!(by_pod, read_members(scope, run, &ask.workloads));
    let (mut owners, members) = (by_pod?, members?);
    owners.complete &= members.complete && !ask.cut;
    owners.by_pod.extend(members.by_pod);
    Ok(owners)
}

/// The pods of `workloads`, a Deployment's through its ReplicaSets, and none of a namesake.
async fn read_members<I, Fut>(
    scope: &ReadScope<'_>,
    run: &I,
    workloads: &[WorkloadName],
) -> Result<Owners, String>
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    let mut owners = read_owners_of_workloads(scope, run, workloads).await?;
    let held = |pod: &PodKey, owner: &WorkloadKey| workloads.iter().any(|w| w.holds(pod, owner));
    owners.by_pod.retain(|pod, owner| held(pod, owner));
    Ok(owners)
}

async fn check_around_with<I, Fut>(
    scope: &ReadScope<'_>,
    run: &I,
    (before, facts): (&KubeFacts, &mut AroundFacts),
    (drawn, (peers, reached)): (&[String], Beside),
) where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    let peers = settle_peers(peers, (&mut facts.kube, &mut facts.notes));
    facts.reached = settle_reached(reached, &mut facts.notes);
    let ask = PodAsk::around_health(before, &facts.kube, (drawn, &peers, &facts.reached));
    settle_health(read_health_with(scope, run, &ask).await, facts);
    let unhealthy = &facts.kube.unhealthy_pods;
    let (info, unowned) =
        unread_details(unhealthy, (before, &facts.kube), (&peers, &facts.reached));
    let (pods, owned) = tokio::join!(
        read_asked(scope, run, &info),
        read_owner_rows(scope, run, &unowned)
    );
    let details = match pods {
        Ok(pods) => (read_owners_of_pods(scope, run, &unowned, owned).await).map(|o| (pods, o)),
        Err(e) => Err(e),
    };
    settle_details(facts, (before, peers), details);
}

/// The superset read counts only the rows of pods asked about, as the info read does.
async fn read_health_with<I, Fut>(
    scope: &ReadScope<'_>,
    run: &I,
    ask: &PodAsk,
) -> Result<UnhealthyPods, String>
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    let parts = ask.parts();
    let reads = parts.iter().map(|part| read_health_part(scope, run, part));
    let mut health = UnhealthyPods {
        complete: true,
        ..Default::default()
    };
    let reads: Vec<_> = reads.collect();
    let read: Vec<_> = futures::stream::iter(reads)
        .buffer_unordered(HEALTH_READS_AT_ONCE)
        .collect()
        .await;
    if !read.is_empty() && read.iter().all(Result::is_err) {
        return read.into_iter().next().unwrap_or(Ok(health));
    }
    for part in read {
        match part {
            Ok(part) => {
                health.complete &= part.complete;
                health.pods.extend(part.pods);
            }
            Err(e) => {
                log::warn!("[IncidentMap] part of the unhealthy-pod read failed: {e}");
                health.complete = false;
            }
        }
    }
    Ok(health)
}

async fn read_health_part<I, Fut>(
    scope: &ReadScope<'_>,
    run: &I,
    ask: &PodAsk,
) -> Result<UnhealthyPods, String>
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    if scope.budget.is_spent() {
        return Err("unhealthy-pod read past the read budget".to_string());
    }
    let (namespaces, names) = (ask.namespaces(), ask.names());
    let query = q_unhealthy_pods(health_secs(scope), (&namespaces, &names))?;
    let read = run(query).await?;
    count(scope, &rows_of_pods(&read, (&namespaces, &names)))?;
    Ok(ask.keep_unhealthy(parse_unhealthy_pods(&read)))
}

/// The Services callers reached by cluster IP, then every cluster IP of those and the ones named,
/// beside their endpoints, then the pods that held the endpoints' IPs.
async fn read_behind_with<I, Fut, R, RFut>(
    scope: &ReadScope<'_>,
    (run, range): (&I, &R),
    lookup: &ServiceLookup,
) -> Result<HashMap<PodKey, Vec<Backing>>, String>
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
    R: Fn(String) -> RFut,
    RFut: Future<Output = Result<Vec<RangeValue>, String>>,
{
    let secs = placement_secs(scope);
    let by_ip = match lookup.ips.is_empty() {
        true => Vec::new(),
        false => {
            let rows = counted(scope, run, q_services_by_ip(&lookup.ips, secs)?).await?;
            within_cap(&rows, "services by address")?;
            rows
        }
    };
    let mut services = lookup.services.clone();
    services.extend(services_of(&by_ip));
    if services.is_empty() {
        return Ok(HashMap::new());
    }
    let namespaces = distinct(services.iter().map(|(n, _)| n.clone()));
    let names = distinct(services.iter().map(|(_, s)| s.clone()));
    let info = async {
        let rows = counted(scope, run, q_service_info(&namespaces, &names, secs)?).await?;
        within_cap(&rows, "service info")?;
        Ok::<_, String>(rows)
    };
    let endpoints = ranged(scope, range, q_endpoints_of(&namespaces, &names)?);
    let (info, endpoints) = tokio::join!(info, endpoints);
    let (info, endpoints) = (info?, endpoints?);
    backing_series_within_cap(&endpoints, &[])?;
    let ips = endpoint_ips(&endpoints);
    if ips.is_empty() {
        return Ok(HashMap::new());
    }
    let pod_ips = ranged(scope, range, q_pod_ips(&ips)?).await?;
    backing_series_within_cap(&endpoints, &pod_ips)?;
    Ok(parse_backings((&endpoints, &pod_ips), &info))
}

/// I3: the pods a selector names, with whether `kube_pod_status_phase` reported for each.
async fn read_pods<I, Fut>(
    scope: &ReadScope<'_>,
    run: &I,
    selector: PodSelector<'_>,
) -> Result<Pods, String>
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    let secs = health_secs(scope);
    let info = counted(scope, run, q_pod_info(selector, secs)?).await?;
    let found = parse_pods(&info, &[]);
    let (namespaces, names) = names_of(found.pods.keys());
    if names.is_empty() {
        return Ok(found);
    }
    let phase = counted(scope, run, q_pod_phase((&namespaces, &names), secs)?).await?;
    let mut pods = parse_pods(&info, &phase);
    pods.complete &= found.complete;
    Ok(pods)
}

/// The `kube_pod_owner` rows of the asked pods and of those on the named nodes, not yet counted.
async fn read_pod_owner_rows<I, Fut>(
    scope: &ReadScope<'_>,
    run: &I,
    (ask, on_nodes): (&PodAsk, &Pods),
) -> Result<Vec<InstantValue>, String>
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    let asked = ask.pairs.iter().map(|(n, p)| (n.clone(), p.clone()));
    let on = on_nodes
        .pods
        .keys()
        .map(|p| (p.namespace.clone(), p.name.clone()));
    let (namespaces, names): (Vec<String>, Vec<String>) = asked.chain(on).unzip();
    let (namespaces, names) = (
        distinct(namespaces.into_iter()),
        distinct(names.into_iter()),
    );
    if names.is_empty() {
        return Ok(Vec::new());
    }
    run(q_pod_owners(
        &namespaces,
        (OwnerBy::Pod, &names),
        health_secs(scope),
    )?)
    .await
}

async fn read_owner_rows<I, Fut>(
    scope: &ReadScope<'_>,
    run: &I,
    pods: &[PodKey],
) -> Result<Vec<InstantValue>, String>
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    let (namespaces, names) = names_of(pods.iter());
    if names.is_empty() {
        return Ok(Vec::new());
    }
    let query = q_pod_owners(&namespaces, (OwnerBy::Pod, &names), health_secs(scope))?;
    run(query).await
}

/// I3: the workload of each of `pods`, from the `kube_pod_owner` rows, then
/// `kube_replicaset_owner`.
async fn read_owners_of_pods<I, Fut>(
    scope: &ReadScope<'_>,
    run: &I,
    pods: &[PodKey],
    owned: Result<Vec<InstantValue>, String>,
) -> Result<Owners, String>
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    let secs = health_secs(scope);
    let (namespaces, names) = names_of(pods.iter());
    if names.is_empty() {
        return Ok(Owners {
            complete: true,
            ..Default::default()
        });
    }
    let read = owned?;
    let owned = rows_of_pods(&read, (&namespaces, &names));
    count(scope, &owned)?;
    let replicasets = label_values(&owned, ("owner_kind", "ReplicaSet"), "owner_name");
    let owners = match replicasets.is_empty() {
        true => Vec::new(),
        false => {
            let query =
                q_replicaset_owners(&namespaces, (OwnerBy::Replicaset, &replicasets), secs)?;
            counted(scope, run, query).await?
        }
    };
    let mut owners = parse_owners(&owners, &owned);
    owners.complete &= read.len() <= PODS_MAX;
    Ok(owners)
}

/// I3: the pods of the named workloads, a Deployment's through its ReplicaSets.
async fn read_owners_of_workloads<I, Fut>(
    scope: &ReadScope<'_>,
    run: &I,
    workloads: &[WorkloadName],
) -> Result<Owners, String>
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    let secs = health_secs(scope);
    let namespaces = distinct(workloads.iter().map(|w| w.namespace.clone()));
    let names = distinct(workloads.iter().map(|w| w.name.clone()));
    if names.is_empty() {
        return Ok(Owners {
            complete: true,
            ..Default::default()
        });
    }
    let query = q_replicaset_owners(&namespaces, (OwnerBy::OwnerName, &names), secs)?;
    let owners = counted(scope, run, query).await?;
    let replicasets = label_values(&owners, ("owner_kind", "Deployment"), "replicaset");
    let owned_by: Vec<String> = names.into_iter().chain(replicasets).collect();
    let query = q_pod_owners(&namespaces, (OwnerBy::OwnerName, &owned_by), secs)?;
    let owned = counted(scope, run, query).await?;
    Ok(parse_owners(&owners, &owned))
}

/// I3: the Kubernetes nodes among `nodes` that `kube_node_info` knows.
async fn read_nodes<I, Fut>(
    scope: &ReadScope<'_>,
    run: &I,
    nodes: &[String],
) -> Result<std::collections::HashSet<NodeKey>, String>
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    if nodes.is_empty() {
        return Ok(Default::default());
    }
    let rows = counted(scope, run, q_node_info(nodes, health_secs(scope))?).await?;
    within_cap(&rows, "node info")?;
    Ok(parse_nodes(&rows))
}

/// I3: the Services each pod owning one of `ips` backed over the placement window, read at a
/// 60-second step; a pod and a Service meet where both held the IP at the same step.
async fn read_backings<I, Fut, R, RFut>(
    scope: &ReadScope<'_>,
    (run, range): (&I, &R),
    ips: &[String],
) -> Result<HashMap<PodKey, Vec<Backing>>, String>
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
    R: Fn(String) -> RFut,
    RFut: Future<Output = Result<Vec<RangeValue>, String>>,
{
    if ips.is_empty() {
        return Ok(HashMap::new());
    }
    let (endpoints, pod_ips) = (q_endpoint_addresses(ips)?, q_pod_ips(ips)?);
    let (endpoints, pod_ips) = tokio::join!(
        ranged(scope, range, endpoints),
        ranged(scope, range, pod_ips)
    );
    let (endpoints, pod_ips) = (endpoints?, pod_ips?);
    backing_series_within_cap(&endpoints, &pod_ips)?;
    let services = service_names(&endpoints);
    let info = match services.is_empty() {
        true => Vec::new(),
        false => {
            let (namespaces, names): (Vec<_>, Vec<_>) = services.into_iter().unzip();
            let query = q_service_info(
                &distinct(namespaces.into_iter()),
                &distinct(names.into_iter()),
                placement_secs(scope),
            )?;
            let rows = counted(scope, run, query).await?;
            within_cap(&rows, "service info")?;
            rows
        }
    };
    Ok(parse_backings((&endpoints, &pod_ips), &info))
}

/// The pods running on the named Kubernetes nodes.
async fn read_on_nodes<I, Fut>(
    scope: &ReadScope<'_>,
    run: &I,
    nodes: &[String],
) -> Result<Pods, String>
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    if nodes.is_empty() {
        return Ok(Pods {
            complete: true,
            ..Default::default()
        });
    }
    read_pods(scope, run, PodSelector::OnNodes(nodes)).await
}

/// The pods an ask names, from a namespace-and-name superset read.
async fn read_asked<I, Fut>(scope: &ReadScope<'_>, run: &I, ask: &PodAsk) -> Result<Pods, String>
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    if ask.pairs.is_empty() {
        return Ok(Pods {
            complete: true,
            ..Default::default()
        });
    }
    let (namespaces, names) = (ask.namespaces(), ask.names());
    let secs = health_secs(scope);
    let selector = PodSelector::Named {
        namespaces: &namespaces,
        names: &names,
    };
    let (info, phase) = tokio::join!(
        counted(scope, run, q_pod_info(selector, secs)?),
        run(q_pod_phase((&namespaces, &names), secs)?)
    );
    let mut found = ask.keep(with_phase(scope, &info?, phase)?);
    found.complete &= !ask.cut;
    Ok(found)
}

/// The pods of `info`; the phase rows count against the budget only once info found a pod.
fn with_phase(
    scope: &ReadScope<'_>,
    info: &[InstantValue],
    phase: Result<Vec<InstantValue>, String>,
) -> Result<Pods, String> {
    let found = parse_pods(info, &[]);
    let (namespaces, names) = names_of(found.pods.keys());
    if names.is_empty() {
        return Ok(found);
    }
    let read = phase?;
    let phase = rows_of_pods(&read, (&namespaces, &names));
    count(scope, &phase)?;
    let mut pods = parse_pods(info, &phase);
    pods.complete &= found.complete && read.len() <= PODS_MAX;
    Ok(pods)
}

/// The rows a read narrowed to `namespaces` and `names`, as a superset, would have returned.
fn rows_of_pods(
    rows: &[InstantValue],
    (namespaces, names): (&[String], &[String]),
) -> Vec<InstantValue> {
    let namespaces: HashSet<&str> = namespaces.iter().map(String::as_str).collect();
    let names: HashSet<&str> = names.iter().map(String::as_str).collect();
    let asked = |r: &&InstantValue| {
        namespaces.contains(r.labels.get_value("namespace").as_str())
            && names.contains(r.labels.get_value("pod").as_str())
    };
    rows.iter().filter(asked).cloned().collect()
}

/// The distinct IPs the pods held.
fn ips_of(pods: &Pods) -> Vec<String> {
    let ips = pods.pods.values().flat_map(|p| p.incarnations.iter());
    distinct(ips.filter_map(|i| i.ip.clone()))
}

fn health_secs(scope: &ReadScope<'_>) -> i64 {
    let (start, end) = scope.windows.health;
    (end - start) / 1_000_000
}

/// The placement window's length; it shares its end with the health window's.
fn placement_secs(scope: &ReadScope<'_>) -> i64 {
    let (start, end) = scope.windows.placement;
    (end - start) / 1_000_000
}

/// Fails past `PODS_MAX` rows: the source `topk` keeps one more than the cap to show the cut.
fn within_cap(rows: &[InstantValue], what: &str) -> Result<(), String> {
    match rows.len() > PODS_MAX {
        true => Err(format!("{what} cut at the cap")),
        false => Ok(()),
    }
}

fn distinct(values: impl Iterator<Item = String>) -> Vec<String> {
    values.collect::<BTreeSet<_>>().into_iter().collect()
}

fn names_of<'a>(pods: impl Iterator<Item = &'a PodKey>) -> (Vec<String>, Vec<String>) {
    let pods: Vec<&PodKey> = pods.collect();
    let namespaces = distinct(pods.iter().map(|p| p.namespace.clone()));
    let names = distinct(pods.iter().map(|p| p.name.clone()));
    (namespaces, names)
}

/// The distinct `want` values of the rows whose `by.0` label is `by.1`.
fn label_values(rows: &[InstantValue], by: (&str, &str), want: &str) -> Vec<String> {
    let kept = rows.iter().filter(|r| r.labels.get_value(by.0) == by.1);
    distinct(
        kept.map(|r| r.labels.get_value(want))
            .filter(|v| !v.is_empty()),
    )
}

fn service_names(endpoints: &[RangeValue]) -> Vec<(String, String)> {
    let named = endpoints.iter().map(|s| {
        (
            s.labels.get_value("namespace"),
            s.labels.get_value("endpoint"),
        )
    });
    named
        .filter(|(namespace, name)| !namespace.is_empty() && !name.is_empty())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

/// One instant read at the window's end, counted against the budget.
async fn instant(scope: &ReadScope<'_>, query: &str) -> Result<Vec<InstantValue>, String> {
    counted(scope, &|query| fetch(scope, query), query.to_string()).await
}

async fn counted<I, Fut>(
    scope: &ReadScope<'_>,
    run: &I,
    query: String,
) -> Result<Vec<InstantValue>, String>
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    let rows = run(query).await?;
    count(scope, &rows)?;
    Ok(rows)
}

/// One instant read at the window's end, not yet counted against the budget.
async fn fetch(scope: &ReadScope<'_>, query: String) -> Result<Vec<InstantValue>, String> {
    gate(scope)?;
    let at = (scope.windows.health.1, CallerKind::Interactive);
    let read = instant_fetched(scope.org, &query, at, READ_TIMEOUT_SECS);
    let fetched = within(read)
        .await
        .map_err(|e| format!("kubernetes read: {e}"))?;
    complete("kubernetes read", &fetched.warnings)?;
    Ok(fetched.value)
}

fn count(scope: &ReadScope<'_>, rows: &[InstantValue]) -> Result<(), String> {
    let bytes = rows.iter().map(|r| series_bytes(&r.labels)).sum();
    take("kubernetes read", scope.budget, bytes)
}

/// One range read, counted against the budget with its samples.
async fn ranged<R, RFut>(
    scope: &ReadScope<'_>,
    range: &R,
    query: String,
) -> Result<Vec<RangeValue>, String>
where
    R: Fn(String) -> RFut,
    RFut: Future<Output = Result<Vec<RangeValue>, String>>,
{
    let series = range(query).await?;
    let bytes = series
        .iter()
        .map(|r| series_bytes(&r.labels) + r.samples.len() * std::mem::size_of::<i64>() * 2)
        .sum();
    take("kubernetes read", scope.budget, bytes)?;
    Ok(series)
}

/// One range read over the placement window at the endpoint step, not yet counted.
async fn fetch_range(scope: &ReadScope<'_>, query: String) -> Result<Vec<RangeValue>, String> {
    gate(scope)?;
    let (start, end) = scope.windows.placement;
    let step = ENDPOINT_STEP_SECS * 1_000_000;
    let read = range_fetched(scope.org, &query, (start, end, step), READ_TIMEOUT_SECS);
    let fetched = within(read)
        .await
        .map_err(|e| format!("kubernetes read: {e}"))?;
    complete("kubernetes read", &fetched.warnings)?;
    Ok(fetched.value)
}

fn gate(scope: &ReadScope<'_>) -> Result<(), String> {
    if !scope.allowed.kubernetes {
        return Err(
            "kubernetes monitoring is not licensed or its streams are unreadable".to_string(),
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::{
        cell::Cell,
        pin::Pin,
        sync::{Arc, Mutex},
    };

    use config::meta::promql::value::{Label, Sample};
    use o2_enterprise::enterprise::alerts::incident_map::{
        kube::WorkloadKind,
        reads::{Allowed, Budget, Reader, Rows, Windows},
    };
    use tokio::sync::Semaphore;

    use super::*;

    type Read<'a> = Pin<Box<dyn Future<Output = Result<Vec<InstantValue>, String>> + 'a>>;

    /// Each read answers as the first entry whose text its query contains, else with no rows.
    type Answers = Vec<(&'static str, Result<Vec<InstantValue>, String>)>;

    const NAMED_INFO: &str = "kube_pod_info{namespace";
    const NODE_PODS: &str = "kube_pod_info{node";
    const PHASE: &str = "kube_pod_status_phase";
    const POD_OWNERS: &str =
        "kube_pod_owner{owner_is_controller=\"true\",namespace=~\"shop\",pod=~";
    const WORKLOAD_PODS: &str =
        "kube_pod_owner{owner_is_controller=\"true\",namespace=~\"shop\",owner_name=~";
    const REPLICASET_OWNERS: &str = "replicaset=~";
    /// The unhealthy-pod read's cap, which no other read uses.
    const HEALTH: &str = "topk(5001";

    fn scope_with<'a>(
        kubernetes: bool,
        (budget, limiter, rows): (&'a Budget, &'a Semaphore, &'a Rows),
    ) -> ReadScope<'a> {
        ReadScope {
            org: "acme",
            trace_streams: &[],
            windows: Windows::of((0, 1_000_000_000)),
            allowed: Allowed {
                traces: true,
                host_metrics: true,
                kubernetes,
                flows: false,
                fabric: false,
            },
            budget,
            limiter,
            rows,
            subject: None,
            reader: Reader::Request,
        }
    }

    /// Logs each query as it starts, and named pods' info as it answers after the others had a
    /// turn.
    fn stub<'a>(log: &'a Mutex<Vec<String>>, answers: &'a Answers) -> impl Fn(String) -> Read<'a> {
        move |query: String| {
            Box::pin(async move {
                log.lock().unwrap().push(query.clone());
                if query.contains(NAMED_INFO) {
                    for _ in 0..10 {
                        tokio::task::yield_now().await;
                    }
                    log.lock().unwrap().push("info answer".to_string());
                }
                let answer = answers.iter().find(|(text, _)| query.contains(text));
                answer.map_or(Ok(Vec::new()), |(_, rows)| rows.clone())
            })
        }
    }

    fn row(pairs: &[(&str, &str)]) -> InstantValue {
        InstantValue {
            labels: pairs
                .iter()
                .map(|(k, v)| Arc::new(Label::new(*k, *v)))
                .collect(),
            sample: Sample::new(0, 1.0),
        }
    }

    fn pod_row(pod: &str, node: &str) -> InstantValue {
        let at = [("k8s_cluster", "c1"), ("namespace", "shop")];
        row(&[at[0], at[1], ("pod", pod), ("uid", pod), ("node", node)])
    }

    fn owner_row(pod: &str, kind: &str, owner: &str) -> InstantValue {
        let at = [("k8s_cluster", "c1"), ("namespace", "shop")];
        row(&[
            at[0],
            at[1],
            ("pod", pod),
            ("owner_kind", kind),
            ("owner_name", owner),
        ])
    }

    fn deployment_row(replicaset: &str, deployment: &str) -> InstantValue {
        let at = [("k8s_cluster", "c1"), ("namespace", "shop")];
        let owner = [("owner_kind", "Deployment"), ("owner_name", deployment)];
        row(&[at[0], at[1], ("replicaset", replicaset), owner[0], owner[1]])
    }

    fn pod_key(name: &str) -> PodKey {
        PodKey {
            cluster: "c1".to_string(),
            namespace: "shop".to_string(),
            name: name.to_string(),
        }
    }

    fn lookups(pods: &[&str], nodes: &[&str], workloads: &[(WorkloadKind, &str)]) -> KubeLookups {
        use o2_enterprise::enterprise::alerts::incident_map::kube::{NodeName, PodName};
        KubeLookups {
            pods: pods
                .iter()
                .map(|name| PodName {
                    cluster: None,
                    namespace: "shop".to_string(),
                    name: name.to_string(),
                })
                .collect(),
            workloads: workloads
                .iter()
                .map(|(kind, name)| WorkloadName {
                    cluster: None,
                    namespace: "shop".to_string(),
                    kind: *kind,
                    name: name.to_string(),
                })
                .collect(),
            nodes: nodes
                .iter()
                .map(|name| NodeName {
                    cluster: None,
                    name: name.to_string(),
                })
                .collect(),
            cut: false,
        }
    }

    fn owner_of(found: &KubeFound, pod: &str) -> Option<(WorkloadKind, String)> {
        let owner = found.owners.by_pod.get(&pod_key(pod))?;
        Some((owner.kind, owner.name.clone()))
    }

    #[tokio::test]
    async fn every_kubernetes_read_without_the_gate_fails_before_it_queries() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(false, (&budget, &limiter, &rows));
        let run = |query| fetch(&scope, query);
        let range = |query| fetch_range(&scope, query);
        assert!(read_unhealthy_nodes(&scope).await.is_err());
        let names = ["shop".to_string()];
        let selector = PodSelector::Named {
            namespaces: &names,
            names: &names,
        };
        assert!(read_pods(&scope, &run, selector).await.is_err());
        assert!(read_nodes(&scope, &run, &names).await.is_err());
        assert!(
            read_backings(&scope, (&run, &range), &["10.0.0.1".to_string()])
                .await
                .is_err()
        );
        let ask = PodAsk {
            pairs: vec![("shop".to_string(), "a".to_string())],
            cut: false,
        };
        assert!(read_health_with(&scope, &run, &ask).await.is_err());
        let lookup = ServiceLookup {
            ips: vec!["10.96.0.7".to_string()],
            ..Default::default()
        };
        assert!(read_behind(&scope, &lookup).await.is_err());
        assert!(read_asked(&scope, &run, &ask).await.is_err());
        let owned = read_pod_owner_rows(&scope, &run, (&ask, &Pods::default())).await;
        assert!(owned.is_err());
    }

    #[tokio::test]
    async fn a_read_with_nothing_to_look_up_succeeds_empty_without_the_gate() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(false, (&budget, &limiter, &rows));
        let run = |query| fetch(&scope, query);
        let range = |query| fetch_range(&scope, query);
        assert!(read_nodes(&scope, &run, &[]).await.unwrap().is_empty());
        assert!(
            read_backings(&scope, (&run, &range), &[])
                .await
                .unwrap()
                .is_empty()
        );
        let behind = read_behind(&scope, &ServiceLookup::default()).await;
        assert!(behind.unwrap().is_empty());
        let health = read_health_with(&scope, &run, &PodAsk::default()).await;
        assert!(health.unwrap().complete);
        let unread = Err("not read".to_string());
        let owners = read_owners_of_pods(&scope, &run, &[], unread).await;
        assert!(owners.unwrap().complete);
        assert!(
            read_owners_of_workloads(&scope, &run, &[])
                .await
                .unwrap()
                .complete
        );
    }

    #[tokio::test]
    async fn phase_and_pod_owners_of_named_pods_start_before_their_info_answers() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(true, (&budget, &limiter, &rows));
        let answers = vec![
            (NAMED_INFO, Ok(vec![pod_row("api-0", "n1")])),
            (PHASE, Ok(vec![pod_row("api-0", "n1")])),
            (
                POD_OWNERS,
                Ok(vec![owner_row("api-0", "StatefulSet", "api")]),
            ),
        ];
        let log = Mutex::new(Vec::new());
        let kube = lookups(&["api-0"], &[], &[]);
        let found = read_found_with(&scope, &kube, (&stub(&log, &answers), &no_series))
            .await
            .0
            .unwrap();
        let log = log.into_inner().unwrap();
        let at = |text: &str| log.iter().position(|l| l.contains(text)).unwrap();
        assert!(at(PHASE) < at("info answer"), "{log:?}");
        assert!(at(POD_OWNERS) < at("info answer"), "{log:?}");
        assert!(found.pods.pods[&pod_key("api-0")].phase_seen);
        let owner = Some((WorkloadKind::StatefulSet, "api".to_string()));
        assert_eq!(owner_of(&found, "api-0"), owner);
    }

    #[tokio::test]
    async fn pods_on_a_node_ask_phase_for_the_names_their_info_returned() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(true, (&budget, &limiter, &rows));
        let answers = vec![(NODE_PODS, Ok(vec![pod_row("web-0", "n1")]))];
        let log = Mutex::new(Vec::new());
        let kube = lookups(&[], &["n1"], &[]);
        read_found_with(&scope, &kube, (&stub(&log, &answers), &no_series))
            .await
            .0
            .unwrap();
        let log = log.into_inner().unwrap();
        let phase_read = |l: &&String| l.contains(PHASE) && !l.contains(HEALTH);
        let phases: Vec<&String> = log.iter().filter(phase_read).collect();
        assert_eq!(phases.len(), 1, "{log:?}");
        assert!(phases[0].contains("pod=~\"web-0\""), "{}", phases[0]);
    }

    #[tokio::test]
    async fn an_owner_row_of_a_pod_name_info_did_not_return_is_dropped() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(true, (&budget, &limiter, &rows));
        let owners = vec![
            owner_row("api-0", "StatefulSet", "api"),
            owner_row("api-1", "StatefulSet", "api"),
        ];
        let answers = vec![
            (NAMED_INFO, Ok(vec![pod_row("api-0", "n1")])),
            (POD_OWNERS, Ok(owners)),
        ];
        let log = Mutex::new(Vec::new());
        let kube = lookups(&["api-0", "api-1"], &[], &[]);
        let found = read_found_with(&scope, &kube, (&stub(&log, &answers), &no_series))
            .await
            .0
            .unwrap();
        assert!(owner_of(&found, "api-0").is_some());
        assert_eq!(owner_of(&found, "api-1"), None);
    }

    /// Info finds neither named `api-0` nor `db-0` of StatefulSet `db`; node `n1` runs `web-0`.
    fn missing_named_pods(phase: Result<Vec<InstantValue>, String>) -> Answers {
        vec![
            (NODE_PODS, Ok(vec![pod_row("web-0", "n1")])),
            (
                WORKLOAD_PODS,
                Ok(vec![owner_row("db-0", "StatefulSet", "db")]),
            ),
            (
                "kube_pod_status_phase{namespace=~\"shop\",pod=~\"api-0",
                phase,
            ),
            (
                POD_OWNERS,
                Ok(vec![owner_row("web-0", "ReplicaSet", "web-5d9")]),
            ),
            (
                REPLICASET_OWNERS,
                Ok(vec![deployment_row("web-5d9", "web")]),
            ),
        ]
    }

    #[tokio::test]
    async fn phase_of_named_pods_info_did_not_find_is_ignored_with_its_error_or_size() {
        let huge = row(&[("namespace", "shop"), ("pod", &"x".repeat(17 << 20))]);
        for phase in [Err("phase read failed".to_string()), Ok(vec![huge])] {
            let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
            let scope = scope_with(true, (&budget, &limiter, &rows));
            let answers = missing_named_pods(phase);
            let log = Mutex::new(Vec::new());
            let kube = lookups(&["api-0"], &["n1"], &[(WorkloadKind::StatefulSet, "db")]);
            let found = read_found_with(&scope, &kube, (&stub(&log, &answers), &no_series))
                .await
                .0
                .unwrap();
            let keys: Vec<&PodKey> = found.pods.pods.keys().collect();
            assert_eq!(keys, [&pod_key("web-0")]);
            let db = Some((WorkloadKind::StatefulSet, "db".to_string()));
            assert_eq!(owner_of(&found, "db-0"), db);
            let web = Some((WorkloadKind::Deployment, "web".to_string()));
            assert_eq!(owner_of(&found, "web-0"), web);
            assert!(!budget.is_spent());
        }
    }

    #[test]
    fn warnings_and_a_spent_budget_fail_a_read() {
        assert!(complete("kubernetes read", &[]).is_ok());
        assert!(complete("kubernetes read", &["node 3 failed".to_string()]).is_err());
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(true, (&budget, &limiter, &rows));
        assert!(take("kubernetes read", scope.budget, 1024).is_ok());
        assert!(take("kubernetes read", scope.budget, usize::MAX).is_err());
        assert!(scope.budget.is_spent());
    }

    #[tokio::test]
    async fn i3_with_nothing_to_look_up_succeeds_with_its_service_addresses_as_their_own_result() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(false, (&budget, &limiter, &rows));
        let nodes = Ok(UnhealthyNodes::default());
        let found = read_found(&scope, &KubeLookups::default(), nodes)
            .await
            .found
            .unwrap();
        assert!(found.backings.unwrap().is_empty());
        assert!(found.pods.complete && found.owners.complete);
    }

    async fn no_series(_: String) -> Result<Vec<RangeValue>, String> {
        Ok(Vec::new())
    }

    fn rule_row(pod: &str, rule: &str) -> InstantValue {
        let at = [("k8s_cluster", "c1"), ("namespace", "shop")];
        row(&[at[0], at[1], ("pod", pod), ("rule", rule)])
    }

    #[tokio::test]
    async fn a_firing_that_names_no_kubernetes_entity_makes_no_pod_query() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(true, (&budget, &limiter, &rows));
        let log = Mutex::new(Vec::new());
        let answers = Answers::new();
        let kube = KubeLookups::default();
        let (found, health, checked) =
            read_found_with(&scope, &kube, (&stub(&log, &answers), &no_series)).await;
        assert!(log.into_inner().unwrap().is_empty());
        assert!(found.unwrap().pods.pods.is_empty());
        assert!(health.unwrap().complete && checked.is_empty());
    }

    #[tokio::test]
    async fn a_named_pods_kin_are_checked_and_only_the_unhealthy_ones_read_in_detail() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(true, (&budget, &limiter, &rows));
        let kin = ["api-0", "api-1", "api-2"].map(|p| owner_row(p, "ReplicaSet", "api-5d9"));
        let sibling = || {
            let at = [
                ("k8s_cluster", "c1"),
                ("namespace", "shop"),
                ("pod", "api-1"),
            ];
            row(&[at[0], at[1], at[2], ("uid", "u1"), ("pod_ip", "10.0.0.6")])
        };
        let answers = vec![
            (HEALTH, Ok(vec![rule_row("api-1", "failed")])),
            ("pod=~\"api-1\"", Ok(vec![sibling()])),
            (NAMED_INFO, Ok(vec![pod_row("api-0", "n1")])),
            (POD_OWNERS, Ok(vec![kin[0].clone()])),
            (WORKLOAD_PODS, Ok(kin.to_vec())),
            (
                "owner_name=~\"api\"",
                Ok(vec![deployment_row("api-5d9", "api")]),
            ),
            (
                REPLICASET_OWNERS,
                Ok(vec![deployment_row("api-5d9", "api")]),
            ),
        ];
        let log = Mutex::new(Vec::new());
        let range = |query: String| {
            let held = |labels: &[(&str, &str)]| RangeValue {
                labels: labels
                    .iter()
                    .map(|(k, v)| Arc::new(Label::new(*k, *v)))
                    .collect(),
                samples: vec![Sample::new(0, 1.0)],
                ..Default::default()
            };
            log.lock().unwrap().push(query.clone());
            let at = [("k8s_cluster", "c1"), ("namespace", "shop")];
            let series = match query.contains("kube_endpoint_address") {
                true => held(&[at[0], at[1], ("endpoint", "api"), ("ip", "10.0.0.6")]),
                false => held(&[at[0], at[1], ("pod", "api-1"), ("pod_ip", "10.0.0.6")]),
            };
            async move { Ok(vec![series]) }
        };
        let kube = lookups(&["api-0"], &[], &[]);
        let (found, health, checked) =
            read_found_with(&scope, &kube, (&stub(&log, &answers), &range)).await;
        let found = found.unwrap();
        assert!(health.unwrap().pods.contains_key(&pod_key("api-1")));
        let pair = |p: &str| ("shop".to_string(), p.to_string());
        assert_eq!(checked, ["api-0", "api-1", "api-2"].map(pair).into());
        let api = Some((WorkloadKind::Deployment, "api".to_string()));
        assert_eq!(owner_of(&found, "api-1"), api);
        assert_eq!(owner_of(&found, "api-2"), None);
        assert!(!found.pods.pods.contains_key(&pod_key("api-2")));
        let backed = found.backings.unwrap();
        assert_eq!(backed[&pod_key("api-1")][0].service.name, "api");
        let log = log.into_inner().unwrap();
        let at = |text: &str| log.iter().position(|l| l.contains(text)).unwrap();
        assert!(at(HEALTH) < at("kube_endpoint_address"), "{log:?}");
    }

    #[tokio::test]
    async fn a_failed_part_of_the_health_read_keeps_what_the_others_found() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(true, (&budget, &limiter, &rows));
        let ask = PodAsk {
            pairs: (0..PODS_MAX + 1)
                .map(|n| ("shop".to_string(), format!("p{n:05}")))
                .collect(),
            cut: false,
        };
        let last = format!("pod=~\"p{PODS_MAX:05}\"");
        for fails_last in [true, false] {
            let run = |query: String| {
                let read = match query.contains(&last) {
                    is_last if is_last == fails_last => Err("timed out".to_string()),
                    true => Ok(vec![rule_row(&format!("p{PODS_MAX:05}"), "failed")]),
                    false => Ok(vec![rule_row("p00000", "failed")]),
                };
                async move { read }
            };
            let health = read_health_with(&scope, &run, &ask).await.unwrap();
            assert!(health.pods.len() == 1 && !health.complete);
        }
        let run = |_: String| async { Err("timed out".to_string()) };
        assert!(read_health_with(&scope, &run, &ask).await.is_err());
    }

    #[tokio::test]
    async fn only_a_few_parts_of_the_health_read_run_at_once() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(true, (&budget, &limiter, &rows));
        let ask = PodAsk {
            pairs: (0..PODS_MAX * 5)
                .map(|n| ("shop".to_string(), format!("p{n:05}")))
                .collect(),
            cut: false,
        };
        let (running, most) = (Cell::new(0), Cell::new(0));
        let run = |_: String| async {
            running.set(running.get() + 1);
            most.set(most.get().max(running.get()));
            tokio::task::yield_now().await;
            running.set(running.get() - 1);
            Ok(Vec::new())
        };
        let health = read_health_with(&scope, &run, &ask).await.unwrap();
        assert!(health.complete);
        assert_eq!(most.get(), HEALTH_READS_AT_ONCE);
    }

    #[tokio::test]
    async fn endpoints_past_their_cap_fail_before_their_pods_are_read() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(true, (&budget, &limiter, &rows));
        let log = Mutex::new(Vec::new());
        let answers = Answers::new();
        let range = |query: String| {
            log.lock().unwrap().push(query);
            async { Ok(vec![RangeValue::default(); PODS_MAX + 1]) }
        };
        let lookup = ServiceLookup {
            services: BTreeSet::from([("db".to_string(), "postgres".to_string())]),
            ..Default::default()
        };
        let read = read_behind_with(&scope, (&stub(&log, &answers), &range), &lookup).await;
        assert!(read.is_err());
        let log = log.into_inner().unwrap();
        assert!(!log.iter().any(|q| q.contains("pod_ip")), "{log:?}");
    }

    #[tokio::test]
    async fn a_failed_read_of_a_named_pods_kin_keeps_the_named_pod_and_its_health() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(true, (&budget, &limiter, &rows));
        let answers = vec![
            (HEALTH, Ok(vec![rule_row("api-0", "failed")])),
            (NAMED_INFO, Ok(vec![pod_row("api-0", "n1")])),
            (
                POD_OWNERS,
                Ok(vec![owner_row("api-0", "StatefulSet", "api")]),
            ),
            (WORKLOAD_PODS, Err("timed out".to_string())),
        ];
        let log = Mutex::new(Vec::new());
        let kube = lookups(&["api-0"], &[], &[]);
        let (found, health, _) =
            read_found_with(&scope, &kube, (&stub(&log, &answers), &no_series)).await;
        let (found, health) = (found.unwrap(), health.unwrap());
        assert!(found.pods.pods.contains_key(&pod_key("api-0")));
        assert!(owner_of(&found, "api-0").is_some());
        assert!(health.pods.contains_key(&pod_key("api-0")) && health.complete);
        assert!(found.siblings.is_err());
    }

    #[tokio::test]
    async fn a_sibling_that_took_a_named_pods_old_ip_leaves_the_named_pods_services() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(true, (&budget, &limiter, &rows));
        let at_ip = |pod: &str, ip: &str| {
            let at = [("k8s_cluster", "c1"), ("namespace", "shop")];
            row(&[at[0], at[1], ("pod", pod), ("uid", pod), ("pod_ip", ip)])
        };
        let owned = ["api-0", "api-1"].map(|p| owner_row(p, "StatefulSet", "api"));
        let answers = vec![
            (HEALTH, Ok(vec![rule_row("api-1", "failed")])),
            ("pod=~\"api-1\"", Ok(vec![at_ip("api-1", "10.0.0.5")])),
            (NAMED_INFO, Ok(vec![at_ip("api-0", "10.0.0.9")])),
            (POD_OWNERS, Ok(vec![owned[0].clone()])),
            (WORKLOAD_PODS, Ok(owned.to_vec())),
        ];
        let range = |query: String| {
            let held = |labels: &[(&str, &str)]| RangeValue {
                labels: labels
                    .iter()
                    .map(|(k, v)| Arc::new(Label::new(*k, *v)))
                    .collect(),
                samples: vec![Sample::new(0, 1.0)],
                ..Default::default()
            };
            let at = [("k8s_cluster", "c1"), ("namespace", "shop")];
            let siblings = query.contains("10\\\\.0\\\\.0\\\\.5") || query.contains("10.0.0.5");
            let (ip, service) = match siblings {
                true => ("10.0.0.5", "old"),
                false => ("10.0.0.9", "current"),
            };
            let series = match query.contains("kube_endpoint_address") {
                true => vec![held(&[at[0], at[1], ("endpoint", service), ("ip", ip)])],
                false => {
                    let pods: &[&str] = if siblings {
                        &["api-0", "api-1"]
                    } else {
                        &["api-0"]
                    };
                    let pod_at = |p: &&str| held(&[at[0], at[1], ("pod", *p), ("pod_ip", ip)]);
                    pods.iter().map(pod_at).collect()
                }
            };
            async move { Ok(series) }
        };
        let log = Mutex::new(Vec::new());
        let kube = lookups(&["api-0"], &[], &[]);
        let (found, ..) = read_found_with(&scope, &kube, (&stub(&log, &answers), &range)).await;
        let backed = found.unwrap().backings.unwrap();
        assert_eq!(backed[&pod_key("api-0")][0].service.name, "current");
        assert_eq!(backed[&pod_key("api-1")][0].service.name, "old");
    }

    #[tokio::test]
    async fn a_cut_read_of_a_named_pods_kin_leaves_the_named_pods_health_complete() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(true, (&budget, &limiter, &rows));
        let namesakes = (0..=PODS_MAX).map(|n| owner_row(&format!("x{n}"), "StatefulSet", "zz"));
        let answers = vec![
            (NAMED_INFO, Ok(vec![pod_row("api-0", "n1")])),
            (
                POD_OWNERS,
                Ok(vec![owner_row("api-0", "StatefulSet", "api")]),
            ),
            (WORKLOAD_PODS, Ok(namesakes.collect())),
        ];
        let log = Mutex::new(Vec::new());
        let kube = lookups(&["api-0"], &[], &[]);
        let (found, health, _) =
            read_found_with(&scope, &kube, (&stub(&log, &answers), &no_series)).await;
        let found = found.unwrap();
        assert!(health.unwrap().complete && found.owners.complete);
        assert_eq!(found.siblings, Ok(false));
    }

    #[tokio::test]
    async fn a_failed_flow_read_still_checks_the_drawn_services_pods() {
        use o2_enterprise::enterprise::alerts::incident_map::placement::PodPlacement;
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(true, (&budget, &limiter, &rows));
        let answers = vec![
            (HEALTH, Ok(vec![rule_row("o-1", "failed")])),
            (NAMED_INFO, Ok(vec![pod_row("o-1", "n1")])),
        ];
        let log = Mutex::new(Vec::new());
        let mut facts = AroundFacts::default();
        facts.kube.placements.push(PodPlacement {
            service: "orders".to_string(),
            pod: pod_key("o-1"),
            uid: None,
            workload: None,
        });
        let before = KubeFacts::default();
        let failed = Some(Err("flow read failed".to_string()));
        check_around_with(
            &scope,
            &stub(&log, &answers),
            (&before, &mut facts),
            (&[], (failed, None)),
        )
        .await;
        assert!(facts.kube.unhealthy_pods.pods.contains_key(&pod_key("o-1")));
        assert!(!facts.kube.health_unread);
        assert!(facts.kube.pods.contains_key(&pod_key("o-1")));
        assert_eq!(facts.notes, ["infra:flows_unreadable"]);
    }
}
