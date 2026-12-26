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
use o2_enterprise::enterprise::alerts::incident_map::{
    flows::{Flows, parse_flows, q_flows},
    kube::{
        NodeKey, PodKey, UnhealthyNodes, UnhealthyPods, WorkloadKey, WorkloadName,
        parse_unhealthy_nodes, parse_unhealthy_pods, q_unhealthy_nodes, q_unhealthy_pods,
    },
    kube_facts::{KubeFound, PodAsk},
    pods::{
        Backing, ENDPOINT_STEP_SECS, OwnerBy, Owners, PODS_MAX, PodSelector, Pods,
        backing_series_within_cap, parse_backings, parse_nodes, parse_owners, parse_pods,
        q_endpoint_addresses, q_node_info, q_pod_info, q_pod_ips, q_pod_owners, q_pod_phase,
        q_replicaset_owners, q_service_info,
    },
    reads::{KubeLookups, READ_TIMEOUT_SECS, ReadScope, within},
};
use promql_service::search::CallerKind;

use super::reads::{complete, series_bytes, take};
use crate::traces::service_graph::v4::read::{instant_fetched, range_fetched};

pub(super) async fn read_unhealthy(
    scope: &ReadScope<'_>,
) -> (
    Result<UnhealthyPods, String>,
    Result<UnhealthyNodes, String>,
) {
    tokio::join!(read_unhealthy_pods(scope), read_unhealthy_nodes(scope))
}

/// Stage 2's I3: the named pods, workloads and nodes, then I4's pods, with their owners and the
/// Services they backed.
pub(super) async fn read_found(
    scope: &ReadScope<'_>,
    kube: &KubeLookups,
    unhealthy: &Result<UnhealthyPods, String>,
) -> Result<KubeFound, String> {
    read_found_with(scope, kube, unhealthy, &|query| fetch(scope, query)).await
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

/// `run` makes one instant read and leaves counting its rows against the budget to the caller.
async fn read_found_with<I, Fut>(
    scope: &ReadScope<'_>,
    kube: &KubeLookups,
    unhealthy: &Result<UnhealthyPods, String>,
    run: &I,
) -> Result<KubeFound, String>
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
        .flat_map(|w| {
            by_workload
                .by_pod
                .iter()
                .filter(|(p, o)| named_workload(w, p, o))
        })
        .map(|(pod, _)| pod.clone())
        .collect();
    let none = UnhealthyPods::default();
    let ask = PodAsk::of(
        kube,
        (&members, &on_nodes),
        unhealthy.as_ref().unwrap_or(&none),
    );
    let (asked, owned) = tokio::join!(
        read_asked(scope, run, &ask),
        read_pod_owner_rows(scope, run, (&ask, &on_nodes))
    );
    let mut pods = asked?;
    pods.merge(on_nodes);
    let keys: Vec<PodKey> = pods.pods.keys().cloned().collect();
    let ips: Vec<String> = pods
        .pods
        .values()
        .flat_map(|p| p.incarnations.iter().filter_map(|i| i.ip.clone()))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let (owners, backings) = tokio::join!(
        read_owners_of_pods(scope, run, &keys, owned),
        read_backings(scope, run, &ips)
    );
    let mut owners = owners?;
    owners.complete &= by_workload.complete;
    owners.by_pod.extend(by_workload.by_pod);
    Ok(KubeFound {
        pods,
        owners,
        nodes,
        backings,
    })
}

async fn read_unhealthy_pods(scope: &ReadScope<'_>) -> Result<UnhealthyPods, String> {
    let rows = instant(scope, &q_unhealthy_pods(health_secs(scope))).await?;
    Ok(parse_unhealthy_pods(&rows))
}

async fn read_unhealthy_nodes(scope: &ReadScope<'_>) -> Result<UnhealthyNodes, String> {
    let rows = instant(scope, &q_unhealthy_nodes(health_secs(scope))).await?;
    Ok(parse_unhealthy_nodes(&rows))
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
async fn read_backings<I, Fut>(
    scope: &ReadScope<'_>,
    run: &I,
    ips: &[String],
) -> Result<HashMap<PodKey, Vec<Backing>>, String>
where
    I: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<InstantValue>, String>>,
{
    if ips.is_empty() {
        return Ok(HashMap::new());
    }
    let (endpoints, pod_ips) = (q_endpoint_addresses(ips)?, q_pod_ips(ips)?);
    let (endpoints, pod_ips) = tokio::join!(range(scope, &endpoints), range(scope, &pod_ips));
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

/// Whether `pod`, owned by `owner`, belongs to the workload a firing named.
fn named_workload(name: &WorkloadName, pod: &PodKey, owner: &WorkloadKey) -> bool {
    owner.kind == name.kind
        && owner.name == name.name
        && pod.namespace == name.namespace
        && name.cluster.as_ref().is_none_or(|c| *c == owner.cluster)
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

/// One range read over the placement window at the endpoint step.
async fn range(scope: &ReadScope<'_>, query: &str) -> Result<Vec<RangeValue>, String> {
    gate(scope)?;
    let (start, end) = scope.windows.placement;
    let step = ENDPOINT_STEP_SECS * 1_000_000;
    let read = range_fetched(scope.org, query, (start, end, step), READ_TIMEOUT_SECS);
    let fetched = within(read)
        .await
        .map_err(|e| format!("kubernetes read: {e}"))?;
    complete("kubernetes read", &fetched.warnings)?;
    let bytes = fetched
        .value
        .iter()
        .map(|r| series_bytes(&r.labels) + r.samples.len() * std::mem::size_of::<i64>() * 2)
        .sum();
    take("kubernetes read", scope.budget, bytes)?;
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
        assert!(read_unhealthy_pods(&scope).await.is_err());
        assert!(read_unhealthy_nodes(&scope).await.is_err());
        let names = ["shop".to_string()];
        let selector = PodSelector::Named {
            namespaces: &names,
            names: &names,
        };
        assert!(read_pods(&scope, &run, selector).await.is_err());
        assert!(read_nodes(&scope, &run, &names).await.is_err());
        assert!(
            read_backings(&scope, &run, &["10.0.0.1".to_string()])
                .await
                .is_err()
        );
        let ask = PodAsk {
            pairs: vec![("shop".to_string(), "a".to_string())],
            cut: false,
        };
        assert!(read_asked(&scope, &run, &ask).await.is_err());
        let owned = read_pod_owner_rows(&scope, &run, (&ask, &Pods::default())).await;
        assert!(owned.is_err());
    }

    #[tokio::test]
    async fn a_read_with_nothing_to_look_up_succeeds_empty_without_the_gate() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(false, (&budget, &limiter, &rows));
        let run = |query| fetch(&scope, query);
        assert!(read_nodes(&scope, &run, &[]).await.unwrap().is_empty());
        assert!(read_backings(&scope, &run, &[]).await.unwrap().is_empty());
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
        let unhealthy = Ok(UnhealthyPods::default());
        let found = read_found_with(&scope, &kube, &unhealthy, &stub(&log, &answers))
            .await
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
        let unhealthy = Ok(UnhealthyPods::default());
        read_found_with(&scope, &kube, &unhealthy, &stub(&log, &answers))
            .await
            .unwrap();
        let log = log.into_inner().unwrap();
        let phases: Vec<&String> = log.iter().filter(|l| l.contains(PHASE)).collect();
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
        let unhealthy = Ok(UnhealthyPods::default());
        let found = read_found_with(&scope, &kube, &unhealthy, &stub(&log, &answers))
            .await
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
            let unhealthy = Ok(UnhealthyPods::default());
            let found = read_found_with(&scope, &kube, &unhealthy, &stub(&log, &answers))
                .await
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
        let unhealthy = Ok(UnhealthyPods::default());
        let found = read_found(&scope, &KubeLookups::default(), &unhealthy)
            .await
            .unwrap();
        assert!(found.backings.unwrap().is_empty());
        assert!(found.pods.complete && found.owners.complete);
    }
}
