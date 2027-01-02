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

use std::collections::{BTreeSet, HashMap};

use config::meta::{
    promql::value::{InstantValue, LabelsExt, RangeValue},
    stream::StreamType,
};
use futures::future::try_join_all;
use o2_enterprise::enterprise::alerts::incident_map::{
    flows::{FLOW_STREAM, FLOWS_MAX, Flows, parse_flows, q_flows},
    kube::{
        NODE_CONDITION_STREAM, NodeKey, PodKey, UNHEALTHY_NODES_MAX, UNHEALTHY_POD_STREAMS,
        UNHEALTHY_PODS_MAX, UnhealthyNodes, UnhealthyPods, WorkloadKey, WorkloadName, instant_rows,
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

use super::reads::{columns_of, complete, run_sql, series_bytes, take};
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
    let nodes: Vec<String> = kube.nodes.iter().map(|n| n.name.clone()).collect();
    let (by_workload, on_nodes, node_info) = tokio::join!(
        read_owners_of_workloads(scope, &kube.workloads),
        read_on_nodes(scope, &nodes),
        read_nodes(scope, &nodes)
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
    let mut pods = read_asked(scope, &ask).await?;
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
        read_owners_of_pods(scope, &keys),
        read_backings(scope, &ips)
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

/// Stage 6: the pods the placement rows named that no earlier stage read.
pub(super) async fn read_fresh(scope: &ReadScope<'_>, fresh: &[PodKey]) -> Result<Pods, String> {
    let ask = PodAsk {
        pairs: fresh
            .iter()
            .map(|p| (p.namespace.clone(), p.name.clone()))
            .collect(),
        cut: false,
    };
    read_asked(scope, &ask).await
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
    gate(scope)?;
    let has = within(columns_of(scope.org, FLOW_STREAM, StreamType::Metrics))
        .await
        .map_err(|e| format!("flow schema: {e}"))?;
    let Some(sql) = q_flows(workloads, has)? else {
        return Ok(parse_flows(&[]));
    };
    let rows = sql_rows(scope, (sql, scope.windows.flow_secs), FLOWS_MAX + 1).await?;
    Ok(parse_flows(&rows))
}

/// I4: one SQL per health rule, all at once.
async fn read_unhealthy_pods(scope: &ReadScope<'_>) -> Result<UnhealthyPods, String> {
    gate(scope)?;
    let schemas = UNHEALTHY_POD_STREAMS.map(|s| columns_of(scope.org, s, StreamType::Metrics));
    let schemas = within(try_join_all(schemas))
        .await
        .map_err(|e| format!("kubernetes schemas: {e}"))?;
    let has = |stream: &str, column: &str| {
        let mut streams = UNHEALTHY_POD_STREAMS.iter().zip(&schemas);
        streams.any(|(s, has)| *s == stream && has(column))
    };
    let rules = q_unhealthy_pods(health_secs(scope), has).into_iter();
    let reads = rules.map(|query| sql_rows(scope, query, UNHEALTHY_PODS_MAX + 1));
    Ok(parse_unhealthy_pods(&try_join_all(reads).await?.concat()))
}

async fn read_unhealthy_nodes(scope: &ReadScope<'_>) -> Result<UnhealthyNodes, String> {
    gate(scope)?;
    let has = within(columns_of(
        scope.org,
        NODE_CONDITION_STREAM,
        StreamType::Metrics,
    ))
    .await
    .map_err(|e| format!("kubernetes schemas: {e}"))?;
    let Some(sql) = q_unhealthy_nodes(has) else {
        return Ok(parse_unhealthy_nodes(&[]));
    };
    let query = (sql, health_secs(scope));
    let rows = sql_rows(scope, query, UNHEALTHY_NODES_MAX + 1).await?;
    Ok(parse_unhealthy_nodes(&rows))
}

/// I3: the pods a selector names, with whether `kube_pod_status_phase` reported for each.
async fn read_pods(scope: &ReadScope<'_>, selector: PodSelector<'_>) -> Result<Pods, String> {
    let secs = health_secs(scope);
    let info = q_pod_info(selector, secs)?;
    if let PodSelector::Named { namespaces, names } = selector {
        let phase = q_pod_phase((namespaces, names), secs)?;
        let (info, phase) = tokio::try_join!(instant(scope, &info), instant(scope, &phase))?;
        return Ok(parse_pods(&info, &phase));
    }
    let info = instant(scope, &info).await?;
    let found = parse_pods(&info, &[]);
    let (namespaces, names) = names_of(found.pods.keys());
    if names.is_empty() {
        return Ok(found);
    }
    let phase = instant(scope, &q_pod_phase((&namespaces, &names), secs)?).await?;
    Ok(parse_pods(&info, &phase))
}

/// I3: the workload of each of `pods`, through `kube_pod_owner` and `kube_replicaset_owner`.
async fn read_owners_of_pods(scope: &ReadScope<'_>, pods: &[PodKey]) -> Result<Owners, String> {
    let secs = health_secs(scope);
    let (namespaces, names) = names_of(pods.iter());
    if names.is_empty() {
        return Ok(Owners {
            complete: true,
            ..Default::default()
        });
    }
    let owned = instant(
        scope,
        &q_pod_owners(&namespaces, (OwnerBy::Pod, &names), secs)?,
    )
    .await?;
    let replicasets = label_values(&owned, ("owner_kind", "ReplicaSet"), "owner_name");
    let owners = match replicasets.is_empty() {
        true => Vec::new(),
        false => {
            let query =
                q_replicaset_owners(&namespaces, (OwnerBy::Replicaset, &replicasets), secs)?;
            instant(scope, &query).await?
        }
    };
    Ok(parse_owners(&owners, &owned))
}

/// I3: the pods of the named workloads, a Deployment's through its ReplicaSets.
async fn read_owners_of_workloads(
    scope: &ReadScope<'_>,
    workloads: &[WorkloadName],
) -> Result<Owners, String> {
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
    let owners = instant(scope, &query).await?;
    let replicasets = label_values(&owners, ("owner_kind", "Deployment"), "replicaset");
    let owned_by: Vec<String> = names.into_iter().chain(replicasets).collect();
    let query = q_pod_owners(&namespaces, (OwnerBy::OwnerName, &owned_by), secs)?;
    let owned = instant(scope, &query).await?;
    Ok(parse_owners(&owners, &owned))
}

/// I3: the Kubernetes nodes among `nodes` that `kube_node_info` knows.
async fn read_nodes(
    scope: &ReadScope<'_>,
    nodes: &[String],
) -> Result<std::collections::HashSet<NodeKey>, String> {
    if nodes.is_empty() {
        return Ok(Default::default());
    }
    let rows = instant(scope, &q_node_info(nodes, health_secs(scope))?).await?;
    within_cap(&rows, "node info")?;
    Ok(parse_nodes(&rows))
}

/// I3: the Services each pod owning one of `ips` backed over the placement window, read at a
/// 60-second step; a pod and a Service meet where both held the IP at the same step.
async fn read_backings(
    scope: &ReadScope<'_>,
    ips: &[String],
) -> Result<HashMap<PodKey, Vec<Backing>>, String> {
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
            let rows = instant(scope, &query).await?;
            within_cap(&rows, "service info")?;
            rows
        }
    };
    Ok(parse_backings((&endpoints, &pod_ips), &info))
}

/// The pods running on the named Kubernetes nodes.
async fn read_on_nodes(scope: &ReadScope<'_>, nodes: &[String]) -> Result<Pods, String> {
    if nodes.is_empty() {
        return Ok(Pods {
            complete: true,
            ..Default::default()
        });
    }
    read_pods(scope, PodSelector::OnNodes(nodes)).await
}

/// The pods an ask names, from a namespace-and-name superset read.
async fn read_asked(scope: &ReadScope<'_>, ask: &PodAsk) -> Result<Pods, String> {
    if ask.pairs.is_empty() {
        return Ok(Pods {
            complete: true,
            ..Default::default()
        });
    }
    let (namespaces, names) = (ask.namespaces(), ask.names());
    let selector = PodSelector::Named {
        namespaces: &namespaces,
        names: &names,
    };
    let mut found = ask.keep(read_pods(scope, selector).await?);
    found.complete &= !ask.cut;
    Ok(found)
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

/// One SQL over the metrics of the last `secs` before the window's end, as instant rows.
async fn sql_rows(
    scope: &ReadScope<'_>,
    (sql, secs): (String, i64),
    size: usize,
) -> Result<Vec<InstantValue>, String> {
    gate(scope)?;
    let end = scope.windows.health.1;
    let window = ((end - secs * 1_000_000, end), size);
    let hits = within(run_sql(scope, (sql, StreamType::Metrics), window))
        .await
        .map_err(|e| format!("kubernetes read: {e}"))?;
    let rows = instant_rows(&hits);
    let bytes = rows.iter().map(|r| series_bytes(&r.labels)).sum();
    take("kubernetes read", scope.budget, bytes)?;
    Ok(rows)
}

/// One instant read at the window's end.
async fn instant(scope: &ReadScope<'_>, query: &str) -> Result<Vec<InstantValue>, String> {
    gate(scope)?;
    let at = (scope.windows.health.1, CallerKind::Interactive);
    let read = instant_fetched(scope.org, query, at, READ_TIMEOUT_SECS);
    let fetched = within(read)
        .await
        .map_err(|e| format!("kubernetes read: {e}"))?;
    complete("kubernetes read", &fetched.warnings)?;
    let bytes = fetched.value.iter().map(|r| series_bytes(&r.labels)).sum();
    take("kubernetes read", scope.budget, bytes)?;
    Ok(fetched.value)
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
    use datafusion::arrow::datatypes::Schema;
    use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache, insert_latest};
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

    #[tokio::test]
    async fn every_kubernetes_read_without_the_gate_fails_before_it_queries() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(false, (&budget, &limiter, &rows));
        assert!(read_unhealthy_pods(&scope).await.is_err());
        assert!(read_unhealthy_nodes(&scope).await.is_err());
        let names = ["shop".to_string()];
        let selector = PodSelector::Named {
            namespaces: &names,
            names: &names,
        };
        assert!(read_pods(&scope, selector).await.is_err());
        assert!(read_nodes(&scope, &names).await.is_err());
        assert!(
            read_backings(&scope, &["10.0.0.1".to_string()])
                .await
                .is_err()
        );
        let pod = PodKey {
            cluster: String::new(),
            namespace: "shop".to_string(),
            name: "a".to_string(),
        };
        assert!(read_owners_of_pods(&scope, &[pod]).await.is_err());
    }

    #[tokio::test]
    async fn a_flow_read_without_the_kubernetes_gate_fails_before_it_queries() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let mut scope = scope_with(false, (&budget, &limiter, &rows));
        scope.allowed.flows = true;
        let orders = WorkloadKey {
            cluster: "c1".to_string(),
            namespace: "shop".to_string(),
            kind: WorkloadKind::Deployment,
            name: "orders".to_string(),
        };
        let refused = read_flow_pairs(&scope, &[orders]).await.unwrap_err();
        assert!(refused.starts_with("kubernetes monitoring"), "{refused}");
    }

    #[tokio::test]
    async fn an_org_without_the_health_streams_has_nothing_unhealthy_and_both_reads_are_whole() {
        let mut cached = STREAM_SCHEMAS_LATEST.write().await;
        for stream in UNHEALTHY_POD_STREAMS.iter().chain(&[NODE_CONDITION_STREAM]) {
            let key = format!("no-kube/metrics/{stream}");
            insert_latest(&mut cached, key, SchemaCache::new(Schema::empty()));
        }
        drop(cached);
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let mut scope = scope_with(true, (&budget, &limiter, &rows));
        scope.org = "no-kube";
        let found = read_unhealthy_pods(&scope).await.unwrap();
        assert!(found.pods.is_empty() && found.complete);
        let found = read_unhealthy_nodes(&scope).await.unwrap();
        assert!(found.nodes.is_empty() && found.complete);
    }

    #[tokio::test]
    async fn a_read_with_nothing_to_look_up_succeeds_empty_without_the_gate() {
        let (budget, limiter, rows) = (Budget::default(), Semaphore::new(1), Rows::default());
        let scope = scope_with(false, (&budget, &limiter, &rows));
        assert!(read_nodes(&scope, &[]).await.unwrap().is_empty());
        assert!(read_backings(&scope, &[]).await.unwrap().is_empty());
        assert!(read_owners_of_pods(&scope, &[]).await.unwrap().complete);
        assert!(
            read_owners_of_workloads(&scope, &[])
                .await
                .unwrap()
                .complete
        );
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
