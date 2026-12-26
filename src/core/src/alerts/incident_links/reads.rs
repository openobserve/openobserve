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

//! The reads behind an incident's anchors: firing labels, Kubernetes state, host liveness,
//! addresses and placement. A read that fails leaves its entities unknown.

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    future::Future,
    sync::{Arc, atomic::AtomicUsize},
    time::Duration,
};

use config::meta::{
    promql::value::Labels,
    search::{AgentOptions, AgentSearchMode, Request, Response, SearchEventType},
    stream::StreamType,
};
use infra::table::alert_incidents::FiringEvidence;
use o2_enterprise::enterprise::alerts::{
    incident_map::{
        addresses::{CallRow, Proof},
        flows::{FlowPair, flow_lookup},
        kube::UnhealthyNodes,
        kube_facts::{KubeFacts, KubeReads, OwnerAsk, unread_pods},
        layer::{AroundFacts, Facts, Liveness},
        placement::{
            PlacementLookup, PlacementRow, host_services_of, placement_rows_of, pod_placements_of,
            workload_placements_of,
        },
        pods::{Owners, Pods},
        reads::{
            AddressLists, Anchored, AroundReads, Budget, Columns, Heard, IncidentLabels, LIVE_SECS,
            Lookups, Query, READ_TIMEOUT_SECS, Reached, ReachedReads, ReadScope, Reader,
            ServiceLookup, answers_of, around_facts, around_hosts, calls_of, charge,
            host_names_bytes, liveness_of, provable, reached_pods, read_named, rows_room,
            run_stage, settle_flows, stage_within_caps, within,
        },
        stages::Drawn,
    },
    incident_membership::evidence::GroupFields,
};
use search_service::input::SearchInput;
use serde_json::Value;

use super::{
    fabric_reads::{fabric_budget, read_fabric_first, read_fabric_rest, run_instant, run_range},
    kube_reads::{
        check_around, read_behind, read_drawn_owners, read_flow_pairs, read_found, read_fresh,
        read_peers, read_unhealthy_nodes,
    },
};
use crate::traces::service_graph::v4::read::{M_HOST_LOAD, instant_fetched, q_host_reports};

/// What a series costs the request's budget besides its labels.
const SERIES_OVERHEAD_BYTES: usize = 32;

/// Stages 5 to 7: the drawn services' placement, hosts, pods and flows and the pods behind the
/// drawn dependencies, then the health of the pods the map can draw; the linker reads nothing.
pub async fn read_around(
    scope: &ReadScope<'_>,
    drawn: &Drawn,
    before: (&Facts, &Proof),
) -> AroundFacts {
    let present = infra::schema::exists(scope.org, StreamType::Metrics, M_HOST_LOAD);
    read_around_when(scope, drawn, before, present).await
}

/// `host_load_present` is only awaited after the cheap guards, so the lookup runs when a scan
/// would. Without host metrics only the host part is skipped; the Kubernetes part still reads.
async fn read_around_when(
    scope: &ReadScope<'_>,
    drawn: &Drawn,
    (before, proof): (&Facts, &Proof),
    host_load_present: impl Future<Output = bool>,
) -> AroundFacts {
    let kubernetes = scope.allowed.kubernetes;
    if scope.reader == Reader::Linker
        || (drawn.names.is_empty() && drawn.dependencies.is_empty())
        || !(scope.allowed.host_metrics || kubernetes)
    {
        return AroundFacts::default();
    }
    let hosts = scope.allowed.host_metrics && host_load_present.await;
    if !(hosts || kubernetes) {
        return AroundFacts::default();
    }
    let reached = async {
        match kubernetes && !drawn.dependencies.is_empty() {
            true => Some(read_reached(scope, drawn, proof).await),
            false => None,
        }
    };
    let drawn_read = read_drawn_first(scope, drawn, before, (hosts, kubernetes));
    let ((mut facts, peers), reached) = tokio::join!(drawn_read, reached);
    if kubernetes {
        check_around(
            scope,
            (&before.kube, &mut facts),
            (&drawn.names, (peers, reached)),
        )
        .await;
    }
    facts
}

/// Reads firing labels beside I6, then I3 and I4 with liveness, then addresses with placement;
/// `may_get` is whether the viewer may read firing labels.
pub async fn read_anchors<R, Fut>(
    scope: &ReadScope<'_>,
    incidents: &[IncidentLabels<'_>],
    (may_get, fields): (bool, &Arc<GroupFields>),
    firing_reader: R,
) -> Anchored
where
    R: FnOnce(Vec<String>) -> Fut,
    Fut: Future<Output = Result<FiringEvidence, String>>,
{
    let mut found = Anchored::default();
    let kubernetes = scope.allowed.kubernetes && scope.reader == Reader::Request;
    let firings = read_named(
        scope,
        incidents,
        (may_get, fields),
        firing_reader,
        &mut found,
    );
    let unhealthy = async {
        match kubernetes {
            true => Some(read_unhealthy_nodes(scope).await),
            false => None,
        }
    };
    let ((), unhealthy) = tokio::join!(firings, unhealthy);
    let mut lookups = Lookups::of(&found, incidents, scope);
    let own_budget = Budget::default();
    let budget = fabric_budget(scope, &own_budget);
    let instant = |query: String, at: i64| run_instant((scope, budget), query, at);
    let range = |query: String, window: (i64, i64, i64)| run_range((scope, budget), query, window);
    let fabric_first = async {
        match &lookups.fabric {
            Some(lookup) => Some(read_fabric_first(&instant, lookup).await),
            None => None,
        }
    };
    let (liveness, kube, fabric_first) = tokio::join!(
        read_liveness(scope, &lookups.hosts),
        read_kube(scope, &lookups, unhealthy),
        fabric_first
    );
    lookups.record_kube(&mut found, kube);
    let names = found
        .facts
        .kube
        .service_names(&found.facts.named, scope.subject);
    lookups.add_services(&found, scope.subject, &names);
    let placement = lookups.placement(&found, kubernetes);
    let answering = async {
        let calls = read_calls(scope, &lookups.lists).await;
        let heard = lookups.heard(&calls);
        let answers = read_answers(scope, &heard.asked).await;
        (calls, answers, heard)
    };
    let query = Query::Placement(&placement);
    let fabric_rest = async {
        match (&lookups.fabric, fabric_first) {
            (Some(lookup), Some(first)) => {
                Some(read_fabric_rest((&instant, &range), lookup, (first, scope.reader)).await)
            }
            _ => None,
        }
    };
    let (services, (calls, answers, heard), fabric) =
        tokio::join!(read_placement(scope, &query), answering, fabric_rest);
    lookups.record(&mut found, ((liveness, services, calls, answers), heard));
    lookups.record_fabric(&mut found, fabric);
    found
}

/// Stage 5's placement, then hosts' liveness beside stage 6's pods and owners, then the flows and
/// the pods of their ends.
async fn read_drawn_first(
    scope: &ReadScope<'_>,
    drawn: &Drawn,
    before: &Facts,
    (hosts, kubernetes): (bool, bool),
) -> (AroundFacts, Option<Result<Owners, String>>) {
    let lookup = PlacementLookup::around(&drawn.names, (hosts, kubernetes));
    let placement = read_placement(scope, &Query::Around(&lookup)).await;
    let rows = placement.as_deref().unwrap_or_default();
    let host_read = async {
        match hosts {
            true => {
                let (found, cut) =
                    around_hosts(&host_services_of(rows), &before.hosts_asked, &drawn.names);
                (cut, read_liveness(scope, &found).await)
            }
            false => (false, Ok(HashMap::new())),
        }
    };
    let pod_read = async {
        match kubernetes {
            true => Some(read_drawn_pods(scope, rows, &before.kube).await),
            false => None,
        }
    };
    let ((hosts_cut, liveness), pods) = tokio::join!(host_read, pod_read);
    let (pods, owners) = pods.unzip();
    let reads = AroundReads {
        services_cut: drawn.cut,
        placement,
        hosts_cut,
        liveness,
        pods,
        owners,
    };
    let mut facts = around_facts(&before.kube, reads);
    let kube = (&before.kube, &facts.kube);
    facts.flows = read_flows(scope, drawn, kube, &mut facts.notes).await;
    let peers = read_peers(scope, &facts.flows).await;
    (facts, peers)
}

/// The pods behind the drawn dependencies: the addresses their callers used, then the answers
/// beside the Kubernetes reads of the Services those addresses name.
async fn read_reached(
    scope: &ReadScope<'_>,
    drawn: &Drawn,
    proof: &Proof,
) -> Result<Reached, String> {
    let asked = proof.by_stream(&drawn.dependencies);
    let calls = calls_of(per_stream(scope, &Query::Reached(&asked)).await?)?;
    let calls = provable(calls, proof);
    let heard = Heard::of_all(&calls);
    let lookup = ServiceLookup::of(&calls);
    let (answers, backings) = tokio::join!(
        read_answers(scope, &heard.asked),
        read_behind(scope, &lookup)
    );
    let reads = ReachedReads {
        calls,
        heard,
        answers: answers?,
        backings: backings?,
        lookup_cut: lookup.cut || drawn.dependencies_cut,
    };
    Ok(reached_pods(proof, &reads))
}

/// Stage 2's I3 and I4, with stage 1's I6 result; `None` when Kubernetes is not read at all.
async fn read_kube(
    scope: &ReadScope<'_>,
    lookups: &Lookups,
    unhealthy_nodes: Option<Result<UnhealthyNodes, String>>,
) -> Option<KubeReads> {
    let nodes = unhealthy_nodes?;
    let kube = lookups.kube.as_ref()?;
    Some(read_found(scope, kube, nodes).await)
}

/// Stage 6: I3 for the pods stage 5 found that earlier stages did not read, beside the owners of
/// the drawn services' pods and workloads that the flow read is built from.
async fn read_drawn_pods(
    scope: &ReadScope<'_>,
    rows: &[PlacementRow],
    before: &KubeFacts,
) -> (Result<Pods, String>, Result<Owners, String>) {
    let ask = OwnerAsk::of(
        &pod_placements_of(rows),
        &workload_placements_of(rows),
        before,
    );
    tokio::join!(
        read_fresh_pods(scope, rows, before),
        read_drawn_owners(scope, &ask)
    )
}

/// Stage 6: I3 for the pods stage 5 found that earlier stages did not read.
async fn read_fresh_pods(
    scope: &ReadScope<'_>,
    rows: &[PlacementRow],
    before: &KubeFacts,
) -> Result<Pods, String> {
    let (fresh, cut) = unread_pods(pod_placements_of(rows), before);
    let mut pods = read_fresh(scope, &fresh).await?;
    pods.complete &= !cut;
    Ok(pods)
}

/// Stage 7: I5 for the flows of the drawn services' workloads.
async fn read_flows(
    scope: &ReadScope<'_>,
    drawn: &Drawn,
    (before, around): (&KubeFacts, &KubeFacts),
    notes: &mut Vec<String>,
) -> BTreeSet<FlowPair> {
    let gated = scope.allowed.flows && scope.allowed.kubernetes;
    if scope.reader == Reader::Linker || !gated {
        return BTreeSet::new();
    }
    let workloads = flow_lookup((before, around), &drawn.names);
    if workloads.is_empty() {
        return BTreeSet::new();
    }
    let read = read_flow_pairs(scope, &workloads).await;
    settle_flows(read, notes)
}

async fn read_liveness(
    scope: &ReadScope<'_>,
    hosts: &[String],
) -> Result<HashMap<String, Liveness>, String> {
    if hosts.is_empty() {
        return Ok(HashMap::new());
    }
    if !scope.allowed.host_metrics {
        return Err("the viewer may not read host metrics, or hosts are not licensed".to_string());
    }
    let end = scope.windows.health.1;
    let window_secs = (end - scope.windows.health.0) / 1_000_000;
    let (all_time, live) = (
        q_host_reports(hosts, window_secs)?,
        q_host_reports(hosts, LIVE_SECS)?,
    );
    let (reported, active) = tokio::join!(
        count_by_host(scope, &all_time, end),
        count_by_host(scope, &live, end)
    );
    let (reported, active) = (reported?, active?);
    Ok(liveness_of(reported, &active))
}

/// The hosts with at least one report for `query`; their names count against the budget.
async fn count_by_host(
    scope: &ReadScope<'_>,
    query: &str,
    at: i64,
) -> Result<HashSet<String>, String> {
    use config::meta::promql::value::LabelsExt;
    let kind = promql_service::search::CallerKind::Interactive;
    let read = instant_fetched(scope.org, query, (at, kind), READ_TIMEOUT_SECS);
    let fetched = within(read)
        .await
        .map_err(|e| format!("liveness not read: {e}"))?;
    if !fetched.warnings.is_empty() {
        return Err("liveness read incomplete".to_string());
    }
    let hosts: HashSet<String> = fetched
        .value
        .iter()
        .filter(|r| r.sample.value > 0.0)
        .map(|r| r.labels.get_value("host_name"))
        .collect();
    if !scope.budget.take(host_names_bytes(&hosts)) {
        return Err("liveness past the read budget".to_string());
    }
    Ok(hosts)
}

async fn read_calls(scope: &ReadScope<'_>, lists: &AddressLists) -> Result<Vec<CallRow>, String> {
    if lists.is_empty() && !lists.rds {
        return Ok(Vec::new());
    }
    calls_of(per_stream(scope, &Query::Calls(lists)).await?)
}

async fn read_answers(scope: &ReadScope<'_>, heard: &[String]) -> Result<HashSet<String>, String> {
    if heard.is_empty() {
        return Ok(HashSet::new());
    }
    Ok(answers_of(
        &per_stream(scope, &Query::Answers(heard)).await?,
    ))
}

async fn read_placement(
    scope: &ReadScope<'_>,
    query: &Query<'_>,
) -> Result<Vec<PlacementRow>, String> {
    let (Query::Placement(lookup) | Query::Around(lookup)) = query else {
        return Ok(Vec::new());
    };
    if lookup.is_empty() {
        return Ok(Vec::new());
    }
    Ok(placement_rows_of(&per_stream(scope, query).await?))
}

/// One SQL per readable trace stream under one deadline; once the rows or the budget run out no
/// further stream starts, and the stage is incomplete.
async fn per_stream(
    scope: &ReadScope<'_>,
    query: &Query<'_>,
) -> Result<Vec<(String, Value)>, String> {
    if scope.trace_streams.is_empty() {
        return Ok(Vec::new());
    }
    if !scope.allowed.traces {
        return Err("traces are not licensed".to_string());
    }
    let tally = scope.tally(query);
    let reads = scope
        .trace_streams
        .iter()
        .map(|stream| read_stream(scope, query, (stream, tally)))
        .collect();
    let deadline = Duration::from_secs(scope.reader.search_timeout_secs() as u64);
    let all = run_stage(reads, scope.limiter, deadline).await?;
    stage_within_caps(scope, tally)?;
    Ok(all)
}

async fn read_stream(
    scope: &ReadScope<'_>,
    query: &Query<'_>,
    (stream, tally): (&str, &AtomicUsize),
) -> Result<Vec<(String, Value)>, String> {
    let left = rows_room(scope, tally)?;
    let cols = columns_of(scope.org, stream).await?;
    let Some(sql) = query.sql(stream, &cols, left + 1) else {
        return Ok(Vec::new());
    };
    let window = (scope.windows.placement, left + 1);
    let hits = match scope.reader {
        Reader::Request => run_sql(scope.org, sql, window).await?,
        Reader::Linker => run_sql_on_querier(scope.org, sql, window).await?,
    };
    charge(scope, (stream, tally), (&hits, left))?;
    Ok(hits.into_iter().map(|h| (stream.to_string(), h)).collect())
}

async fn columns_of(org: &str, stream: &str) -> Result<Columns, String> {
    let schema = infra::schema::get(org, stream, StreamType::Traces)
        .await
        .map_err(|e| format!("schema of {stream} not read: {e}"))?;
    Ok(Columns::of(|name| schema.field_with_name(name).is_ok()))
}

/// Runs one SQL over a trace stream on this node's querier role; a partial answer is a failure.
async fn run_sql(
    org: &str,
    sql: String,
    window: ((i64, i64), usize),
) -> Result<Vec<Value>, String> {
    let input = sql_input(org, sql, window, Reader::Request);
    let response = search_service::search(input)
        .await
        .map_err(|e| format!("read failed: {e}"))?;
    complete_hits(response)
}

/// Runs one SQL on a Background querier, as a partitioned search that returns inline and ends
/// within the linker's timeout; a scheduler node has no querier of its own.
async fn run_sql_on_querier(
    org: &str,
    sql: String,
    window: ((i64, i64), usize),
) -> Result<Vec<Value>, String> {
    let input = sql_input(org, sql, window, Reader::Linker);
    let response = search_service::grpc_search::grpc_search(input)
        .await
        .and_then(|output| output.into_response())
        .map_err(|e| format!("read failed: {e}"))?;
    complete_hits(response)
}

fn sql_input(
    org: &str,
    sql: String,
    ((start, end), size): ((i64, i64), usize),
    reader: Reader,
) -> SearchInput {
    let mut req = Request::new(sql, start, end)
        .with_size(size as i64)
        .with_timeout(reader.search_timeout_secs())
        .with_search_type(SearchEventType::Other);
    if reader == Reader::Linker {
        req = req.with_agent_options(AgentOptions {
            mode: AgentSearchMode::Partition,
            ..Default::default()
        });
    }
    SearchInput::internal(config::ider::generate(), org, StreamType::Traces, req)
}

pub(super) fn complete(read: &str, warnings: &[String]) -> Result<(), String> {
    match warnings.is_empty() {
        true => Ok(()),
        false => Err(format!("{read} incomplete: {}", warnings.join("; "))),
    }
}

pub(super) fn take(read: &str, budget: &Budget, bytes: usize) -> Result<(), String> {
    match budget.take(bytes) {
        true => Ok(()),
        false => Err(format!("{read} past the read budget")),
    }
}

pub(super) fn series_bytes(labels: &Labels) -> usize {
    let text: usize = labels.iter().map(|l| l.name.len() + l.value.len()).sum();
    text + SERIES_OVERHEAD_BYTES
}

fn complete_hits(response: Response) -> Result<Vec<Value>, String> {
    if response.is_partial || !response.function_error.is_empty() {
        return Err("read incomplete".to_string());
    }
    Ok(response.hits)
}

#[cfg(test)]
mod tests {
    use o2_enterprise::enterprise::alerts::incident_map::reads::{
        Allowed, Budget, Rows, STREAMS_IN_FLIGHT, Shared, Windows,
    };
    use tokio::sync::Semaphore;

    use super::*;

    async fn never_called(_: Vec<String>) -> Result<FiringEvidence, String> {
        panic!("the label reader must not be called")
    }

    #[tokio::test]
    async fn an_unlicensed_or_unreadable_stream_skips_its_read_with_a_note() {
        let budget = Budget::default();
        let streams = vec!["default".to_string()];
        let scope = ReadScope {
            org: "acme",
            trace_streams: &streams,
            windows: Windows::of((0, 1_000_000_000)),
            allowed: Allowed {
                traces: false,
                host_metrics: false,
                kubernetes: false,
                flows: false,
                fabric: false,
            },
            budget: &budget,
            limiter: &Semaphore::new(STREAMS_IN_FLIGHT),
            rows: &Rows::default(),
            subject: None,
            reader: Reader::Request,
        };
        let values = serde_json::json!({"host": "vm1"});
        let incidents = [IncidentLabels {
            id: "i1",
            group_values: &values,
            opened_at: 0,
        }];
        let fields = Arc::new(GroupFields::new(
            &o2_enterprise::enterprise::common::semantic_config::load_defaults_from_file(),
        ));
        let found = read_anchors(&scope, &incidents, (false, &fields), never_called).await;
        assert_eq!(
            found.notes,
            [
                "infra:hosts_unreadable",
                "infra:host_services_partial",
                "infra:addresses_partial"
            ]
        );
        assert!(!found.facts.liveness_complete && !found.facts.calls_complete);
    }

    #[tokio::test]
    async fn the_label_reader_is_called_only_with_incident_get_and_its_labels_win_over_group_values()
     {
        use std::sync::Mutex;

        use infra::table::alert_incidents::{FiringLabels, IncidentFirings};
        let budget = Budget::default();
        let streams = vec!["default".to_string()];
        let scope = ReadScope {
            org: "acme",
            trace_streams: &streams,
            windows: Windows::of((0, 1_000_000_000)),
            allowed: Allowed {
                traces: false,
                host_metrics: false,
                kubernetes: false,
                flows: false,
                fabric: false,
            },
            budget: &budget,
            limiter: &Semaphore::new(STREAMS_IN_FLIGHT),
            rows: &Rows::default(),
            subject: Some("i1"),
            reader: Reader::Request,
        };
        let values = serde_json::json!({"host": "from-group-values"});
        let incidents = [IncidentLabels {
            id: "i1",
            group_values: &values,
            opened_at: 0,
        }];
        let fields = Arc::new(GroupFields::new(
            &o2_enterprise::enterprise::common::semantic_config::load_defaults_from_file(),
        ));
        let hosts_of = |found: &Anchored| -> Vec<String> {
            found.facts.named["i1"]
                .iter()
                .filter_map(|n| n.host.as_ref().map(|h| h.name.clone()))
                .collect()
        };
        let without = read_anchors(&scope, &incidents, (false, &fields), never_called).await;
        assert_eq!(hosts_of(&without), ["from-group-values"]);
        assert!(without.services.is_empty());
        assert!(!without.notes.iter().any(|n| n.contains("firing_labels")));
        let asked: Mutex<Option<Vec<String>>> = Mutex::new(None);
        let reader = |ids: Vec<String>| {
            *asked.lock().unwrap() = Some(ids);
            async {
                Ok(FiringEvidence {
                    read: HashMap::from([(
                        "i1".to_string(),
                        IncidentFirings {
                            sets: vec![FiringLabels {
                                incident_id: "i1".to_string(),
                                fired_at: 5,
                                labels: Some(r#"{"host_name":"from-labels"}"#.to_string()),
                            }],
                            total: 1,
                            ..Default::default()
                        },
                    )]),
                    ..Default::default()
                })
            }
        };
        let with = read_anchors(&scope, &incidents, (true, &fields), reader).await;
        assert_eq!(hosts_of(&with), ["from-labels"]);
        assert_eq!(asked.lock().unwrap().clone(), Some(vec!["i1".to_string()]));
    }

    #[tokio::test]
    async fn a_viewer_who_may_not_read_the_port_state_streams_gets_no_devices_and_no_note() {
        use infra::table::alert_incidents::{FiringLabels, IncidentFirings};
        let budget = Budget::default();
        let scope = ReadScope {
            org: "acme",
            trace_streams: &[],
            windows: Windows::of((0, 1_000_000_000)),
            allowed: Allowed {
                traces: false,
                host_metrics: false,
                kubernetes: false,
                flows: false,
                fabric: false,
            },
            budget: &budget,
            limiter: &Semaphore::new(STREAMS_IN_FLIGHT),
            rows: &Rows::default(),
            subject: Some("sw"),
            reader: Reader::Request,
        };
        let values = serde_json::json!({});
        let incidents = [IncidentLabels {
            id: "sw",
            group_values: &values,
            opened_at: 0,
        }];
        let fields = Arc::new(GroupFields::new(
            &o2_enterprise::enterprise::common::semantic_config::load_defaults_from_file(),
        ));
        let reader = |_: Vec<String>| async {
            Ok(FiringEvidence {
                read: HashMap::from([(
                    "sw".to_string(),
                    IncidentFirings {
                        sets: vec![FiringLabels {
                            incident_id: "sw".to_string(),
                            fired_at: 5,
                            labels: Some(
                                r#"{"hostname":"leaf-1","chassis_id":"aa:01"}"#.to_string(),
                            ),
                        }],
                        total: 1,
                        fabric_cut: false,
                    },
                )]),
                absent: Default::default(),
                later_only: Default::default(),
                unread: Default::default(),
            })
        };
        let found = read_anchors(&scope, &incidents, (true, &fields), reader).await;
        assert!(found.facts.fabric.wiring.devices().is_empty());
        assert!(!found.notes.iter().any(|n| n.starts_with("infra:fabric")));
        let named = &found.facts.named["sw"][0];
        assert_eq!(named.device.name.as_deref(), Some("leaf-1"));
    }

    #[test]
    fn the_linker_searches_by_partitions_within_thirty_seconds_and_the_request_does_not() {
        let window = ((1, 2), 10);
        let linker = sql_input("acme", "SELECT 1".to_string(), window, Reader::Linker);
        let options = linker.req.agent_options.as_ref();
        assert_eq!(options.map(|o| o.mode), Some(AgentSearchMode::Partition));
        assert_eq!(linker.req.timeout, 30);
        assert_eq!(linker.req.search_type, Some(SearchEventType::Other));
        let request = sql_input("acme", "SELECT 1".to_string(), window, Reader::Request);
        assert!(request.req.agent_options.is_none());
        assert_eq!(request.req.timeout, 10);
        assert_eq!(request.req.search_type, Some(SearchEventType::Other));
    }

    #[tokio::test]
    async fn the_linker_reads_labels_and_addresses_but_no_hosts() {
        let budget = Budget::default();
        let streams = vec!["default".to_string()];
        let notes_of = async |reader| {
            let scope = ReadScope {
                org: "acme",
                trace_streams: &streams,
                windows: Windows::of((0, 1_000_000_000)),
                allowed: Allowed {
                    traces: false,
                    host_metrics: false,
                    kubernetes: false,
                    flows: false,
                    fabric: false,
                },
                budget: &budget,
                limiter: &Semaphore::new(STREAMS_IN_FLIGHT),
                rows: &Rows::default(),
                subject: None,
                reader,
            };
            let values = serde_json::json!({"host": "vm1"});
            let incidents = [IncidentLabels {
                id: "i1",
                group_values: &values,
                opened_at: 0,
            }];
            let fields = Arc::new(GroupFields::new(
                &o2_enterprise::enterprise::common::semantic_config::load_defaults_from_file(),
            ));
            read_anchors(&scope, &incidents, (false, &fields), never_called)
                .await
                .notes
        };
        let host_note = |notes: &[String]| notes.iter().any(|n| n.starts_with("infra:host"));
        assert!(host_note(&notes_of(Reader::Request).await));
        assert_eq!(notes_of(Reader::Linker).await, ["infra:addresses_partial"]);
    }

    fn around_scope<'a>(
        shared: &'a Shared,
        streams: &'a [String],
        (reader, allowed): (Reader, bool),
    ) -> ReadScope<'a> {
        around_scope_with(shared, streams, (reader, allowed, allowed))
    }

    fn around_scope_with<'a>(
        shared: &'a Shared,
        streams: &'a [String],
        (reader, traces, host_metrics): (Reader, bool, bool),
    ) -> ReadScope<'a> {
        ReadScope {
            org: "acme",
            trace_streams: streams,
            windows: Windows::trailing_hour(1_000_000_000),
            allowed: Allowed {
                traces,
                host_metrics,
                kubernetes: false,
                flows: false,
                fabric: false,
            },
            budget: &shared.budget,
            limiter: &shared.limiter,
            rows: &shared.rows,
            subject: None,
            reader,
        }
    }

    fn asked_vm1() -> Facts {
        Facts {
            hosts_asked: vec!["vm1".to_string()],
            ..Default::default()
        }
    }

    fn drawn(names: &[&str], cut: bool) -> Drawn {
        Drawn {
            names: names.iter().map(|n| n.to_string()).collect(),
            dependencies: Vec::new(),
            cut,
            dependencies_cut: false,
        }
    }

    #[tokio::test]
    async fn the_linker_runs_no_stage_5_read_even_with_everything_allowed() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        let scope = around_scope(&shared, &streams, (Reader::Linker, true));
        let facts = read_around(
            &scope,
            &drawn(&["orders"], true),
            (&asked_vm1(), &Proof::default()),
        )
        .await;
        assert!(facts.host_services.is_empty() && facts.liveness.is_empty());
        assert!(facts.notes.is_empty());
        assert!(!shared.budget.is_spent());
    }

    #[tokio::test]
    async fn stage_5_without_host_metrics_runs_no_scan_and_adds_no_note() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        let scope = around_scope_with(&shared, &streams, (Reader::Request, true, false));
        let facts = read_around_when(
            &scope,
            &drawn(&["orders"], true),
            (&Facts::default(), &Proof::default()),
            std::future::ready(true),
        )
        .await;
        assert!(facts.host_services.is_empty() && facts.liveness.is_empty());
        assert!(facts.notes.is_empty());
        let tally = scope.tally(&Query::Around(&PlacementLookup::default()));
        assert_eq!(tally.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn stage_5_without_host_metrics_still_reads_pods_when_kubernetes_is_allowed() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        assert!(!shared.budget.take(usize::MAX));
        let mut scope = around_scope_with(&shared, &streams, (Reader::Request, true, false));
        scope.allowed.kubernetes = true;
        let facts = read_around_when(
            &scope,
            &drawn(&["orders"], false),
            (&Facts::default(), &Proof::default()),
            std::future::ready(true),
        )
        .await;
        assert_eq!(
            facts.notes,
            ["infra:host_services_partial"],
            "the scan was tried"
        );
        assert!(facts.liveness.is_empty() && facts.host_services.is_empty());
        scope.allowed.kubernetes = false;
        let quiet = read_around_when(
            &scope,
            &drawn(&["orders"], false),
            (&Facts::default(), &Proof::default()),
            std::future::ready(true),
        )
        .await;
        assert!(
            quiet.notes.is_empty(),
            "no host metrics and no Kubernetes read nothing"
        );
    }

    #[tokio::test]
    async fn stage_5_without_a_host_load_stream_but_with_kubernetes_still_scans_for_pods() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        assert!(!shared.budget.take(usize::MAX));
        let mut scope = around_scope(&shared, &streams, (Reader::Request, true));
        scope.allowed.kubernetes = true;
        let facts = read_around_when(
            &scope,
            &drawn(&["orders"], false),
            (&Facts::default(), &Proof::default()),
            std::future::ready(false),
        )
        .await;
        assert_eq!(facts.notes, ["infra:host_services_partial"]);
    }

    #[tokio::test]
    async fn stage_5_without_a_host_load_stream_runs_no_scan_and_adds_no_note() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        let scope = around_scope(&shared, &streams, (Reader::Request, true));
        let facts = read_around_when(
            &scope,
            &drawn(&["orders"], true),
            (&Facts::default(), &Proof::default()),
            std::future::ready(false),
        )
        .await;
        assert!(facts.host_services.is_empty() && facts.notes.is_empty());
        let tally = scope.tally(&Query::Around(&PlacementLookup::default()));
        assert_eq!(tally.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert!(!shared.budget.is_spent());
    }

    #[tokio::test]
    async fn the_host_load_lookup_waits_for_the_cheap_guards() {
        let asked = std::cell::Cell::new(false);
        let lookup = async {
            asked.set(true);
            true
        };
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        let scope = around_scope(&shared, &streams, (Reader::Linker, true));
        read_around_when(
            &scope,
            &drawn(&["orders"], false),
            (&Facts::default(), &Proof::default()),
            lookup,
        )
        .await;
        assert!(!asked.get());
    }

    #[tokio::test]
    async fn stage_5_with_nothing_drawn_reads_nothing_and_says_nothing() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        let scope = around_scope_with(&shared, &streams, (Reader::Request, false, true));
        let facts = read_around_when(
            &scope,
            &drawn(&[], false),
            (&Facts::default(), &Proof::default()),
            std::future::ready(true),
        )
        .await;
        assert!(facts.host_services.is_empty() && facts.notes.is_empty());
    }

    #[tokio::test]
    async fn a_graph_of_dependencies_alone_still_looks_behind_them() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        let mut scope = around_scope(&shared, &streams, (Reader::Request, true));
        scope.allowed.kubernetes = true;
        shared.budget.take(64 * 1024 * 1024);
        let mut asked = drawn(&[], false);
        asked.dependencies = vec!["orders".to_string()];
        let before = (&Facts::default(), &Proof::default());
        let facts = read_around_when(&scope, &asked, before, std::future::ready(false)).await;
        assert_eq!(facts.notes, ["infra:addresses_partial"]);
    }

    #[tokio::test]
    async fn an_unlicensed_stage_5_leaves_its_hosts_unknown_with_notes_and_the_cut_is_noted() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        let scope = around_scope_with(&shared, &streams, (Reader::Request, false, true));
        let facts = read_around_when(
            &scope,
            &drawn(&["orders"], true),
            (&Facts::default(), &Proof::default()),
            std::future::ready(true),
        )
        .await;
        assert!(facts.host_services.is_empty() && facts.liveness.is_empty());
        assert_eq!(
            facts.notes,
            ["infra:services_cut", "infra:host_services_partial"]
        );
    }

    #[tokio::test]
    async fn stage_5_shares_the_requests_budget_so_a_spent_one_cuts_its_read_with_a_note() {
        let shared = Shared::default();
        assert!(!shared.budget.take(usize::MAX));
        let streams = vec!["default".to_string()];
        let scope = around_scope(&shared, &streams, (Reader::Request, true));
        let facts = read_around_when(
            &scope,
            &drawn(&["orders"], false),
            (&Facts::default(), &Proof::default()),
            std::future::ready(true),
        )
        .await;
        assert!(facts.host_services.is_empty());
        assert_eq!(facts.notes, ["infra:host_services_partial"]);
    }

    #[tokio::test]
    async fn the_linker_runs_no_search_when_no_incident_has_labels_it_can_use() {
        let budget = Budget::default();
        let streams = vec!["default".to_string()];
        let scope = ReadScope {
            org: "acme",
            trace_streams: &streams,
            windows: Windows::trailing_hour(1_000_000_000),
            allowed: Allowed {
                traces: false,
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
        let found = read_calls(&scope, &AddressLists::default()).await;
        assert_eq!(found, Ok(Vec::new()));
    }

    #[tokio::test]
    async fn a_read_the_allowance_or_budget_cut_short_leaves_the_incident_unresolved() {
        use o2_enterprise::enterprise::alerts::incident_map::nodes::{Kinds, resolve_nodes};
        let budget = Budget::default();
        assert!(!budget.take(usize::MAX));
        let streams = vec!["default".to_string()];
        let scope = ReadScope {
            org: "acme",
            trace_streams: &streams,
            windows: Windows::trailing_hour(1_000_000_000),
            allowed: Allowed {
                traces: true,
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
        let values = serde_json::json!({"host": "vm1"});
        let incidents = [IncidentLabels {
            id: "i1",
            group_values: &values,
            opened_at: 0,
        }];
        let fields = Arc::new(GroupFields::new(
            &o2_enterprise::enterprise::common::semantic_config::load_defaults_from_file(),
        ));
        let found = read_anchors(&scope, &incidents, (false, &fields), never_called).await;
        assert!(!found.facts.calls_complete);
        assert!(found.notes.iter().any(|n| n == "infra:addresses_partial"));
        assert!(
            resolve_nodes(&found.facts, &Kinds::default())
                .found
                .is_empty()
        );
    }

    fn orders_on_a_workload() -> Facts {
        use o2_enterprise::enterprise::alerts::incident_map::{
            kube::{PodKey, WorkloadKey, WorkloadKind},
            placement::PodPlacement,
        };
        let mut facts = Facts::default();
        facts.kube.placements.push(PodPlacement {
            service: "orders".to_string(),
            pod: PodKey {
                cluster: "c1".to_string(),
                namespace: "shop".to_string(),
                name: "orders-1".to_string(),
            },
            uid: None,
            workload: Some(WorkloadKey {
                cluster: "c1".to_string(),
                namespace: "shop".to_string(),
                kind: WorkloadKind::Deployment,
                name: "orders".to_string(),
            }),
        });
        facts
    }

    #[tokio::test]
    async fn stage_7_reads_no_flows_without_the_flow_gate_or_for_the_linker() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        assert!(!shared.budget.take(usize::MAX));
        let mut scope = around_scope_with(&shared, &streams, (Reader::Request, true, false));
        scope.allowed.kubernetes = true;
        let before = orders_on_a_workload();
        let drawn = drawn(&["orders"], false);
        let off = read_around_when(
            &scope,
            &drawn,
            (&before, &Proof::default()),
            std::future::ready(true),
        )
        .await;
        assert!(off.flows.is_empty());
        assert!(!off.notes.iter().any(|n| n.starts_with("infra:flows")));
        scope.allowed.flows = true;
        scope.reader = Reader::Linker;
        let linker = read_around_when(
            &scope,
            &drawn,
            (&before, &Proof::default()),
            std::future::ready(true),
        )
        .await;
        assert!(linker.flows.is_empty());
        assert!(linker.notes.is_empty());
    }

    #[tokio::test]
    async fn stage_7_without_kubernetes_reads_no_flows_even_with_the_flow_gate() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        assert!(!shared.budget.take(usize::MAX));
        let mut scope = around_scope_with(&shared, &streams, (Reader::Request, true, true));
        scope.allowed.flows = true;
        let before = orders_on_a_workload();
        let facts = read_around_when(
            &scope,
            &drawn(&["orders"], false),
            (&before, &Proof::default()),
            std::future::ready(true),
        )
        .await;
        assert!(facts.flows.is_empty());
        assert!(!facts.notes.iter().any(|n| n.starts_with("infra:flows")));
    }

    #[tokio::test]
    async fn stage_7_with_no_workload_to_ask_about_reads_nothing_and_says_nothing() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        assert!(!shared.budget.take(usize::MAX));
        let mut scope = around_scope_with(&shared, &streams, (Reader::Request, true, false));
        scope.allowed.kubernetes = true;
        scope.allowed.flows = true;
        let facts = read_around_when(
            &scope,
            &drawn(&["orders"], false),
            (&Facts::default(), &Proof::default()),
            std::future::ready(true),
        )
        .await;
        assert!(facts.flows.is_empty());
        assert!(!facts.notes.iter().any(|n| n.starts_with("infra:flows")));
    }

    #[tokio::test]
    async fn a_flow_read_the_spent_budget_stops_leaves_r4_out_with_a_note() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        assert!(!shared.budget.take(usize::MAX));
        let mut scope = around_scope_with(&shared, &streams, (Reader::Request, true, false));
        scope.allowed.kubernetes = true;
        scope.allowed.flows = true;
        let facts = read_around_when(
            &scope,
            &drawn(&["orders"], false),
            (&orders_on_a_workload(), &Proof::default()),
            std::future::ready(true),
        )
        .await;
        assert!(facts.flows.is_empty());
        assert!(facts.notes.iter().any(|n| n == "infra:flows_unreadable"));
    }

    #[tokio::test]
    async fn the_flow_read_without_its_gate_fails_before_it_queries() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        let scope = around_scope_with(&shared, &streams, (Reader::Request, true, true));
        let workload = o2_enterprise::enterprise::alerts::incident_map::kube::WorkloadKey {
            cluster: "c1".to_string(),
            namespace: "shop".to_string(),
            kind: o2_enterprise::enterprise::alerts::incident_map::kube::WorkloadKind::Deployment,
            name: "orders".to_string(),
        };
        assert!(read_flow_pairs(&scope, &[workload]).await.is_err());
    }
}
