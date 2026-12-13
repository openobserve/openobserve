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

//! Links one pair of incidents along the remembered call graph.

use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};

use config::meta::{
    alerts::incident_links::{LinkEvidence, LinkPathEdge},
    correlation::FieldAlias,
};
use o2_enterprise::enterprise::alerts::incident_membership::evidence::{
    AlertFacts, GraphEdge, GraphScopes, GraphShape, GroupFields,
};

use super::{
    evidence::{EdgeJudgement, ScopeData, judge_edge, scope_states, split_scopes},
    rules::{
        EdgeVerdict, Limits, LinkIncident, LocationRule, Outcome, evidence_window, is_older_open,
        location_rule, outcome, pair_verdict,
    },
};
use crate::traces::service_graph::v4::remembered::{
    EdgeSeries, Grid, RememberedRead, RememberedStates, reference_slice,
};

type ScopeKey = (String, String);
/// A scope and the slice its states are judged at.
pub type StatesKey = (ScopeKey, usize);

/// What the rules found between two incidents.
#[derive(Clone, Debug, PartialEq)]
pub struct PairLink {
    /// The incident that is the likely cause; none for "possibly related".
    pub cause: Option<String>,
    pub path: Vec<LinkPathEdge>,
}

/// The fourteen-day read and the 24-hour graph shape, ready to judge pairs.
pub struct Linker {
    scopes: BTreeMap<ScopeKey, ScopeData>,
    /// Where each service sits, by the slice a pair's evidence ends at: only edges seen up to it.
    graphs: HashMap<usize, GraphScopes>,
    hubs: HashMap<ScopeKey, GraphShape>,
    fields: Arc<GroupFields>,
    flush_secs: i64,
    /// The silent and idle states of the scope and slice last judged; one at a time, so pairs
    /// that share them should be judged together.
    states: Option<(StatesKey, RememberedStates)>,
    grid: Grid,
}

impl Linker {
    /// `hub_edges` are the edges that carried calls in the last 24 hours, whole graph.
    pub fn new(
        read: RememberedRead,
        failed: Vec<EdgeSeries>,
        hub_edges: Vec<GraphEdge>,
        flush_secs: i64,
    ) -> Self {
        let mut by_scope: HashMap<ScopeKey, Vec<(String, String)>> = HashMap::new();
        for e in hub_edges {
            by_scope
                .entry((e.env, e.stream))
                .or_default()
                .push((e.client, e.server));
        }
        let groups = [
            FieldAlias::new("service", "Service", &["service"]),
            FieldAlias::new("environment", "Environment", &["environment"]),
        ];
        let grid = read.grid;
        Self {
            scopes: split_scopes(read, failed),
            graphs: HashMap::new(),
            hubs: by_scope
                .into_iter()
                .map(|(scope, edges)| (scope, GraphShape::new(edges)))
                .collect(),
            fields: Arc::new(GroupFields::new(&groups)),
            flush_secs,
            states: None,
            grid,
        }
    }

    /// The link between two incidents, or none when the rules give none.
    pub fn link(&mut self, x: &LinkIncident, y: &LinkIncident) -> Option<PairLink> {
        let (sx, sy) = (x.service.as_deref()?, y.service.as_deref()?);
        let location = location_rule(x, y);
        if sx == sy || location == LocationRule::Never {
            return None;
        }
        let (window_start, window_end) = evidence_window(x, y);
        let at = window_end.min(self.grid.end());
        let (found, hub) = match self.picked_scope(x, y, at) {
            Ok(scope) => self.in_scope(&scope, (sx, sy), (window_start, at)),
            Err(_) => {
                let env = x.environment.as_deref().or(y.environment.as_deref());
                self.across_scopes((sx, sy), env, at)
            }
        };
        if found.is_empty() {
            return None;
        }
        let verdict = pair_verdict(
            &found
                .iter()
                .map(|f| (f.edge.client.as_str(), f.edge.server.as_str(), f.verdict))
                .collect::<Vec<_>>(),
        );
        let limits = Limits {
            hub,
            location: Some(location),
            older_open: is_older_open(x, y),
        };
        let cause = match outcome(&verdict, limits)? {
            Outcome::LikelyCause(service) if service == sx => Some(x.id.clone()),
            Outcome::LikelyCause(_) => Some(y.id.clone()),
            Outcome::PossiblyRelated => None,
        };
        let mut path: Vec<LinkPathEdge> = found.into_iter().map(|f| f.edge).collect();
        path.sort_by_cached_key(|e| {
            (
                e.trace_stream.clone(),
                e.agent_env.clone(),
                e.client.clone(),
                e.server.clone(),
            )
        });
        Some(PairLink { cause, path })
    }

    /// The states a pair is judged with, if it sits in one scope; pairs with the same key share
    /// them.
    pub fn states_key(&mut self, x: &LinkIncident, y: &LinkIncident) -> Option<StatesKey> {
        let (_, window_end) = evidence_window(x, y);
        let at = window_end.min(self.grid.end());
        let scope = self.picked_scope(x, y, at).ok()?;
        let slice = self.scopes.get(&scope)?.read.grid.floor_index(at);
        Some((scope, slice))
    }

    /// The one scope holding both services, by the edges seen up to `at`.
    fn picked_scope(
        &mut self,
        x: &LinkIncident,
        y: &LinkIncident,
        at: i64,
    ) -> Result<ScopeKey, String> {
        let (fx, fy) = (self.facts(x), self.facts(y));
        let slice = self.grid.floor_index(at);
        let scopes = &self.scopes;
        let graph = self
            .graphs
            .entry(slice)
            .or_insert_with(|| GraphScopes::new(seen_up_to(scopes, slice)));
        graph.pick(&fx, &fy).map(|(scope, _)| scope.clone())
    }

    /// Both services sit in one scope: the edges between them there, judged, and whether either
    /// is a hub of it.
    fn in_scope(
        &mut self,
        key: &ScopeKey,
        (a, b): (&str, &str),
        (window_start, at): (i64, i64),
    ) -> (Vec<Found>, bool) {
        let Some(scope) = self.scopes.get(key) else {
            return (vec![], false);
        };
        let hub = self
            .hubs
            .get(key)
            .is_some_and(|shape| shape.is_hub(a) || shape.is_hub(b));
        let ref_idx = reference_slice(&scope.read, &scope.stream, at);
        let last = ref_idx.unwrap_or_else(|| scope.read.grid.floor_index(at));
        let edges = scope.edges_between(a, b, last);
        if edges.is_empty() {
            return (vec![], hub);
        }
        let states_key = (key.clone(), scope.read.grid.floor_index(at));
        if self.states.as_ref().is_some_and(|(k, _)| *k != states_key) {
            self.states = None;
        }
        let (_, states) = self
            .states
            .get_or_insert_with(|| (states_key, scope_states(scope, at, self.flush_secs)));
        let found = edges
            .into_iter()
            .map(|edge| {
                let EdgeJudgement { evidence, verdict } =
                    judge_edge(scope, edge, states, (window_start, at));
                Found {
                    edge: path_edge(scope, edge, evidence),
                    verdict,
                }
            })
            .collect();
        (found, hub)
    }

    /// No one scope holds both services: any edge between them in a scope of the pair's
    /// environment makes it possibly related at most, so none is judged; a hub there counts.
    fn across_scopes(
        &self,
        (a, b): (&str, &str),
        env: Option<&str>,
        at: i64,
    ) -> (Vec<Found>, bool) {
        let mut found = Vec::new();
        let mut hub = false;
        for (key, scope) in &self.scopes {
            if env.is_some_and(|env| env != scope.env) {
                continue;
            }
            let last = scope.read.grid.floor_index(at);
            for edge in scope.edges_between(a, b, last) {
                found.push(Found {
                    edge: path_edge(scope, edge, vec![]),
                    verdict: EdgeVerdict::NoEvidence,
                });
                hub |= self
                    .hubs
                    .get(key)
                    .is_some_and(|shape| shape.is_hub(a) || shape.is_hub(b));
            }
        }
        (found, hub)
    }

    fn facts(&self, incident: &LinkIncident) -> AlertFacts {
        let labels = [
            ("service", incident.service.clone()),
            ("environment", incident.environment.clone()),
        ];
        AlertFacts {
            labels: labels
                .into_iter()
                .filter_map(|(k, v)| Some((k.to_string(), v?)))
                .collect(),
            fields: self.fields.clone(),
            ..Default::default()
        }
    }
}

/// One edge found between two services, with what it shows.
struct Found {
    edge: LinkPathEdge,
    verdict: EdgeVerdict,
}

fn seen_up_to(scopes: &BTreeMap<ScopeKey, ScopeData>, slice: usize) -> Vec<GraphEdge> {
    scopes
        .values()
        .flat_map(|scope| {
            let read = &scope.read;
            read.edges
                .iter()
                .filter(|e| !e.is_entry())
                .filter(|e| {
                    read.last_seen_slice(&e.key.trace_stream, &e.calls, slice)
                        .is_some()
                })
                .map(|e| GraphEdge {
                    env: e.key.agent_env.clone(),
                    stream: e.key.trace_stream.clone(),
                    client: e.key.client.clone(),
                    server: e.key.server.clone(),
                })
        })
        .collect()
}

fn path_edge(scope: &ScopeData, edge: &EdgeSeries, evidence: Vec<LinkEvidence>) -> LinkPathEdge {
    LinkPathEdge {
        client: edge.key.client.clone(),
        server: edge.key.server.clone(),
        trace_stream: scope.stream.clone(),
        agent_env: scope.env.clone(),
        evidence,
    }
}

#[cfg(test)]
mod tests {
    use chrono::{TimeZone, Utc};
    use config::meta::alerts::incident_links::SilentSide;

    use super::*;
    use crate::traces::service_graph::v4::remembered::{EdgeKey, Grid, NodeSeries};

    const STREAM: &str = "traces";
    const MIN: i64 = 60_000_000;

    /// A Wednesday at noon, with ten weekdays of history behind it.
    fn wednesday() -> i64 {
        Utc.with_ymd_and_hms(2026, 12, 9, 12, 0, 0)
            .unwrap()
            .timestamp_micros()
    }

    fn grid() -> Grid {
        Grid::ending_at(wednesday())
    }

    fn steady(per_slice: f64) -> Vec<f64> {
        vec![per_slice; grid().len]
    }

    fn zero_tail(slices: usize, mut calls: Vec<f64>) -> Vec<f64> {
        let n = calls.len();
        calls[n - slices..].fill(0.0);
        calls
    }

    /// `per_slice` failed calls in the last hour.
    fn failing_hour(per_slice: f64) -> Vec<f64> {
        let mut failed = vec![0.0; grid().len];
        let n = failed.len();
        failed[n - 12..].fill(per_slice);
        failed
    }

    fn edge(stream: &str, client: &str, server: &str, calls: Vec<f64>) -> EdgeSeries {
        EdgeSeries {
            key: EdgeKey {
                trace_stream: stream.to_string(),
                agent_env: String::new(),
                client: client.to_string(),
                server: server.to_string(),
            },
            client_type: String::new(),
            connection_type: String::new(),
            calls,
        }
    }

    /// Keeps the stream from reading quiet when the edge under test goes silent.
    fn busy_elsewhere() -> EdgeSeries {
        edge(STREAM, "a", "b", steady(50.0))
    }

    fn node(name: &str, calls: Vec<f64>) -> NodeSeries {
        NodeSeries {
            trace_stream: STREAM.to_string(),
            server: name.to_string(),
            calls,
        }
    }

    fn read_of(edges: Vec<EdgeSeries>, nodes: Vec<NodeSeries>) -> RememberedRead {
        let streams: Vec<String> = edges.iter().map(|e| e.key.trace_stream.clone()).collect();
        RememberedRead {
            grid: grid(),
            edges,
            nodes,
            v4_only: true,
            coverage: streams
                .into_iter()
                .map(|s| (s, vec![true; grid().len]))
                .collect(),
            stream_totals: BTreeMap::new(),
        }
        .with_edge_totals()
    }

    fn linker(
        edges: Vec<EdgeSeries>,
        failed: Vec<EdgeSeries>,
        nodes: Vec<NodeSeries>,
        hub_edges: Vec<GraphEdge>,
    ) -> Linker {
        Linker::new(read_of(edges, nodes), failed, hub_edges, 60)
    }

    fn incident(id: &str, service: &str, onset_ago_min: i64) -> LinkIncident {
        LinkIncident {
            id: id.to_string(),
            onset: wednesday() - onset_ago_min * MIN,
            unresolved: true,
            resolved_at: None,
            service: Some(service.to_string()),
            cluster: None,
            namespace: None,
            environment: None,
        }
    }

    fn checkout_calls_payments() -> Vec<EdgeSeries> {
        vec![edge(STREAM, "checkout", "payments", steady(100.0))]
    }

    fn payments_fails() -> Vec<EdgeSeries> {
        vec![edge(STREAM, "checkout", "payments", failing_hour(30.0))]
    }

    fn callers_of(server: &str, n: usize) -> Vec<GraphEdge> {
        (0..n)
            .map(|i| GraphEdge {
                env: String::new(),
                stream: STREAM.to_string(),
                client: format!("caller{i}"),
                server: server.to_string(),
            })
            .collect()
    }

    fn checkout_and_payments() -> (LinkIncident, LinkIncident) {
        (
            incident("checkout-inc", "checkout", 30),
            incident("payments-inc", "payments", 20),
        )
    }

    #[test]
    fn errors_on_the_called_service_make_its_incident_the_likely_cause() {
        let mut l = linker(checkout_calls_payments(), payments_fails(), vec![], vec![]);
        let (checkout, payments) = checkout_and_payments();
        let found = l
            .link(&checkout, &payments)
            .expect("an edge with errors links");
        assert_eq!(found.cause.as_deref(), Some("payments-inc"));
        let edge = &found.path[0];
        assert_eq!(
            (edge.client.as_str(), edge.server.as_str()),
            ("checkout", "payments")
        );
        assert_eq!(edge.trace_stream, STREAM);
        assert_eq!(edge.evidence.len(), 1);
        assert_eq!(edge.evidence[0].failed, Some(360));
        // the same pair asked the other way round gives the same answer
        assert_eq!(l.link(&payments, &checkout), Some(found));
    }

    #[test]
    fn a_pair_with_no_edge_computes_no_states() {
        let edges = vec![
            edge(STREAM, "checkout", "payments", steady(100.0)),
            edge(STREAM, "ledger", "orders", steady(100.0)),
        ];
        let mut l = linker(edges, vec![], vec![], vec![]);
        let (checkout, ledger) = (
            incident("checkout-inc", "checkout", 30),
            incident("ledger-inc", "ledger", 20),
        );
        assert!(
            l.states_key(&checkout, &ledger).is_some(),
            "one scope holds both"
        );
        assert!(l.link(&checkout, &ledger).is_none());
        assert!(l.states.is_none());
        let (checkout, payments) = checkout_and_payments();
        l.link(&checkout, &payments);
        assert!(l.states.is_some());
    }

    #[test]
    fn a_namesake_that_appears_after_the_pairs_cutoff_does_not_change_its_scope() {
        // the pair's evidence ends 80 minutes before the view's end; `payments` shows up in
        // another stream only in the last half hour
        let mut failed = vec![0.0; grid().len];
        let n = failed.len();
        failed[n - 26..n - 16].fill(30.0);
        let mut later = vec![0.0; grid().len];
        later[n - 6..].fill(50.0);
        let edges = vec![
            edge(STREAM, "checkout", "payments", steady(100.0)),
            edge("other", "ledger", "payments", later),
        ];
        let failed = vec![edge(STREAM, "checkout", "payments", failed)];
        let mut l = linker(edges, failed, vec![], vec![]);
        let checkout = incident("checkout-inc", "checkout", 120);
        let payments = incident("payments-inc", "payments", 110);
        let found = l.link(&checkout, &payments).unwrap();
        assert_eq!(found.cause.as_deref(), Some("payments-inc"));
        assert_eq!(found.path.len(), 1);
        // asked about a later pair, the namesake counts
        let (checkout, payments) = checkout_and_payments();
        assert_eq!(l.link(&checkout, &payments).unwrap().cause, None);
    }

    #[test]
    fn counters_of_a_named_stream_without_coverage_marks_name_no_cause() {
        let mut read = read_of(checkout_calls_payments(), vec![]);
        read.coverage.clear();
        let mut l = Linker::new(read, payments_fails(), vec![], 60);
        let (checkout, payments) = checkout_and_payments();
        let found = l.link(&checkout, &payments).unwrap();
        assert_eq!(found.cause, None);
        assert!(found.path[0].evidence.is_empty());
    }

    #[test]
    fn an_edge_with_no_evidence_is_possibly_related() {
        let mut l = linker(checkout_calls_payments(), vec![], vec![], vec![]);
        let (checkout, payments) = checkout_and_payments();
        let found = l.link(&checkout, &payments).unwrap();
        assert_eq!(found.cause, None);
        assert_eq!(found.path.len(), 1);
        assert!(found.path[0].evidence.is_empty());
    }

    #[test]
    fn no_edge_between_the_services_gives_no_link() {
        let mut l = linker(checkout_calls_payments(), vec![], vec![], vec![]);
        let checkout = incident("a", "checkout", 30);
        assert!(l.link(&checkout, &incident("b", "ledger", 20)).is_none());
        assert!(l.link(&checkout, &incident("c", "checkout", 20)).is_none());
        let mut unplaced = incident("d", "payments", 20);
        unplaced.service = None;
        assert!(l.link(&checkout, &unplaced).is_none());
    }

    #[test]
    fn a_hub_at_either_end_needs_evidence() {
        let (checkout, payments) = checkout_and_payments();
        let hub_edges = callers_of("payments", 6);
        let mut quiet = linker(checkout_calls_payments(), vec![], vec![], hub_edges.clone());
        assert!(quiet.link(&checkout, &payments).is_none());
        let mut failing = linker(
            checkout_calls_payments(),
            payments_fails(),
            vec![],
            hub_edges,
        );
        let found = failing
            .link(&checkout, &payments)
            .expect("errors link a hub");
        assert_eq!(found.cause.as_deref(), Some("payments-inc"));
    }

    #[test]
    fn a_service_in_two_trace_streams_is_possibly_related_whatever_the_errors() {
        let edges = vec![
            edge(STREAM, "checkout", "payments", steady(100.0)),
            edge("other", "checkout", "payments", steady(100.0)),
        ];
        let failed = vec![edge(STREAM, "checkout", "payments", failing_hour(30.0))];
        let mut l = linker(edges, failed, vec![], vec![]);
        let (checkout, payments) = checkout_and_payments();
        let found = l.link(&checkout, &payments).unwrap();
        assert_eq!(found.cause, None);
        assert_eq!(found.path.len(), 2);
        assert!(found.path.iter().all(|e| e.evidence.is_empty()));
    }

    #[test]
    fn an_incident_environment_picks_the_scope_of_a_repeated_name() {
        let mut prod = edge(STREAM, "checkout", "payments", steady(100.0));
        prod.key.agent_env = "prod".to_string();
        let mut stage = edge(STREAM, "checkout", "payments", steady(100.0));
        stage.key.agent_env = "stage".to_string();
        let mut failed = edge(STREAM, "checkout", "payments", failing_hour(30.0));
        failed.key.agent_env = "prod".to_string();
        let mut l = linker(vec![prod, stage], vec![failed], vec![], vec![]);
        let (mut checkout, mut payments) = checkout_and_payments();
        checkout.environment = Some("prod".to_string());
        let found = l.link(&checkout, &payments).unwrap();
        assert_eq!(found.cause.as_deref(), Some("payments-inc"));
        assert_eq!(found.path.len(), 1);
        assert_eq!(found.path[0].agent_env, "prod");
        payments.environment = Some("stage".to_string());
        assert!(l.link(&checkout, &payments).is_none());
    }

    #[test]
    fn a_prod_pair_is_not_linked_through_staging_traffic() {
        let mut prod = edge(STREAM, "checkout", "ledger", steady(100.0));
        prod.key.agent_env = "prod".to_string();
        let mut stage = edge(STREAM, "checkout", "payments", steady(100.0));
        stage.key.agent_env = "stage".to_string();
        let mut l = linker(vec![prod, stage], vec![], vec![], vec![]);
        let (mut checkout, mut payments) = checkout_and_payments();
        assert!(l.link(&checkout, &payments).is_some());
        checkout.environment = Some("prod".to_string());
        payments.environment = Some("prod".to_string());
        assert!(l.link(&checkout, &payments).is_none());
        checkout.environment = None;
        assert!(l.link(&checkout, &payments).is_none());
    }

    #[test]
    fn the_linker_holds_the_states_of_one_scope_and_slice_at_a_time() {
        let in_env = |env: &str| {
            let mut e = edge(STREAM, "checkout", "payments", steady(100.0));
            e.key.agent_env = env.to_string();
            e
        };
        let mut l = linker(
            vec![in_env("prod"), in_env("stage")],
            vec![],
            vec![],
            vec![],
        );
        let (mut checkout, mut payments) = checkout_and_payments();
        let mut in_scope = |env: &str| {
            checkout.environment = Some(env.to_string());
            payments.environment = Some(env.to_string());
            assert!(l.link(&checkout, &payments).is_some());
            let key = l.states_key(&checkout, &payments).unwrap();
            assert_eq!(l.states.as_ref().map(|(k, _)| k), Some(&key));
            key
        };
        let prod = in_scope("prod");
        let stage = in_scope("stage");
        assert_eq!((prod.0.0.as_str(), stage.0.0.as_str()), ("prod", "stage"));
        assert_eq!(prod.1, stage.1);
    }

    #[test]
    fn a_cluster_on_one_incident_only_caps_the_link_at_possibly_related() {
        let mut l = linker(checkout_calls_payments(), payments_fails(), vec![], vec![]);
        let (mut checkout, mut payments) = checkout_and_payments();
        checkout.cluster = Some("c1".to_string());
        let found = l.link(&checkout, &payments).unwrap();
        assert_eq!(found.cause, None);
        assert_eq!(found.path[0].evidence.len(), 1);
        payments.cluster = Some("c1".to_string());
        assert!(l.link(&checkout, &payments).unwrap().cause.is_some());
        payments.cluster = Some("c2".to_string());
        assert!(l.link(&checkout, &payments).is_none());
    }

    #[test]
    fn a_service_that_stopped_answering_is_the_cause_while_its_caller_lives() {
        let calls = zero_tail(1, steady(20.0));
        let nodes = vec![
            node("payments", calls.clone()),
            node("checkout", steady(20.0)),
        ];
        let edges = vec![
            edge(STREAM, "checkout", "payments", calls),
            busy_elsewhere(),
        ];
        let mut l = linker(edges, vec![], nodes, vec![]);
        let (checkout, payments) = checkout_and_payments();
        let found = l.link(&checkout, &payments).unwrap();
        assert_eq!(found.cause.as_deref(), Some("payments-inc"));
        assert_eq!(found.path[0].evidence[0].silent, Some(SilentSide::Server));
    }

    #[test]
    fn a_narrowed_read_keeps_silence_evidence_while_the_stream_is_busy_elsewhere() {
        let edges = vec![edge(
            STREAM,
            "checkout",
            "payments",
            zero_tail(1, steady(20.0)),
        )];
        let nodes = vec![node("payments", steady(20.0))];
        let (checkout, payments) = checkout_and_payments();
        let narrowed = read_of(edges.clone(), nodes.clone());
        let found = Linker::new(narrowed, vec![], vec![], 60)
            .link(&checkout, &payments)
            .unwrap();
        assert!(
            found.path[0].evidence.is_empty(),
            "the narrowed sum is quiet"
        );
        let mut whole = read_of(edges, nodes);
        whole
            .stream_totals
            .insert(STREAM.to_string(), steady(500.0));
        let found = Linker::new(whole, vec![], vec![], 60)
            .link(&checkout, &payments)
            .unwrap();
        assert_eq!(found.cause.as_deref(), Some("checkout-inc"));
        assert_eq!(found.path[0].evidence[0].silent, Some(SilentSide::Client));
    }

    #[test]
    fn a_dependency_last_seen_before_the_fourteen_days_does_not_link() {
        let mut calls = vec![0.0; grid().len];
        calls[12] = 40.0;
        let mut l = linker(
            vec![edge(STREAM, "checkout", "payments", calls)],
            vec![],
            vec![],
            vec![],
        );
        let (checkout, payments) = checkout_and_payments();
        assert!(l.link(&checkout, &payments).is_none());
    }

    #[test]
    fn a_caller_that_stopped_sending_is_the_cause_while_the_called_service_lives() {
        let edges = vec![
            edge(STREAM, "checkout", "payments", zero_tail(1, steady(20.0))),
            busy_elsewhere(),
        ];
        let nodes = vec![node("payments", steady(20.0))];
        let mut l = linker(edges, vec![], nodes, vec![]);
        let (checkout, payments) = checkout_and_payments();
        let found = l.link(&checkout, &payments).unwrap();
        assert_eq!(found.cause.as_deref(), Some("checkout-inc"));
    }

    #[test]
    fn errors_outrank_silence_when_the_edge_shows_both() {
        let calls = zero_tail(1, steady(20.0));
        let mut failed = vec![0.0; grid().len];
        let n = failed.len();
        failed[n - 6..n - 1].fill(8.0);
        let edges = vec![
            edge(STREAM, "checkout", "payments", calls),
            busy_elsewhere(),
        ];
        let failed = vec![edge(STREAM, "checkout", "payments", failed)];
        let mut l = linker(edges, failed, vec![node("payments", steady(20.0))], vec![]);
        let (checkout, payments) = checkout_and_payments();
        let found = l.link(&checkout, &payments).unwrap();
        // silence alone blames the caller; the errors blame the called service
        assert_eq!(found.cause.as_deref(), Some("payments-inc"));
        assert_eq!(found.path[0].evidence.len(), 2);
    }

    #[test]
    fn evidence_after_the_later_onset_plus_half_an_hour_is_not_read() {
        // both incidents opened three hours ago; the failures are in the last hour
        let mut l = linker(checkout_calls_payments(), payments_fails(), vec![], vec![]);
        let (checkout, payments) = (
            incident("checkout-inc", "checkout", 190),
            incident("payments-inc", "payments", 180),
        );
        let found = l.link(&checkout, &payments).unwrap();
        assert_eq!(found.cause, None);
        assert!(found.path[0].evidence.is_empty());
    }

    #[test]
    fn an_incident_left_open_for_days_links_only_as_a_likely_cause() {
        let old = incident("old-inc", "checkout", 330);
        let payments = incident("payments-inc", "payments", 20);
        let mut quiet = linker(checkout_calls_payments(), vec![], vec![], vec![]);
        assert!(quiet.link(&old, &payments).is_none());
        let failed = vec![edge(STREAM, "checkout", "payments", failing_hour(40.0))];
        let mut failing = linker(checkout_calls_payments(), failed, vec![], vec![]);
        let found = failing.link(&old, &payments).unwrap();
        assert_eq!(found.cause.as_deref(), Some("payments-inc"));
        let mut resolved = old.clone();
        resolved.unresolved = false;
        resolved.resolved_at = Some(wednesday() - 300 * MIN);
        assert!(quiet.link(&resolved, &payments).is_some());
    }
}
