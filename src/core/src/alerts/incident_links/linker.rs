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

//! Links one pair of incidents along the calls of the day before their evidence ends.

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
    evidence::{ScopeData, carried_in_day, judge_edge, split_scopes},
    rules::{
        EdgeVerdict, Limits, LinkIncident, LocationRule, Outcome, baseline_end, evidence_window,
        is_older_open, location_rule, outcome, pair_verdict,
    },
};
use crate::traces::service_graph::v4::slices::{EdgeSeries, EdgeSlices, Grid, slice_floor};

/// Entry traffic places its service under a client no edge has, so a service named like the
/// entry client is placed by its own calls alone.
const ENTRY_CLIENT: &str = "";

type ScopeKey = (String, String);

/// What the rules found between two incidents.
#[derive(Clone, Debug, PartialEq)]
pub struct PairLink {
    /// The incident that is the likely cause; none for "possibly related".
    pub cause: Option<String>,
    pub path: Vec<LinkPathEdge>,
}

/// The edge slices and the 24-hour graph shape, ready to judge pairs.
pub struct Linker {
    scopes: BTreeMap<ScopeKey, ScopeData>,
    /// Where each service sits, by the slice a pair's evidence ends at: only edges and entry
    /// traffic with calls in the day up to it.
    graphs: HashMap<usize, GraphScopes>,
    hubs: HashMap<ScopeKey, GraphShape>,
    fields: Arc<GroupFields>,
    grid: Grid,
}

impl Linker {
    /// `hub_edges` are the edges that carried calls in the last 24 hours, whole graph.
    pub fn new(slices: EdgeSlices, hub_edges: Vec<GraphEdge>) -> Self {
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
        let grid = slices.grid;
        Self {
            scopes: split_scopes(slices),
            graphs: HashMap::new(),
            hubs: by_scope
                .into_iter()
                .map(|(scope, edges)| (scope, GraphShape::new(edges)))
                .collect(),
            fields: Arc::new(GroupFields::new(&groups)),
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
        // Days end on a slice end, so each is a whole number of slices.
        let at = slice_floor(window_end.min(self.grid.end()));
        let (found, hub) = match self.picked_scope(x, y, at) {
            Ok(scope) => {
                let window = (window_start, at);
                self.in_scope(&scope, (sx, sy), window, slice_floor(baseline_end(x, y)))
            }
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
                .map(|f| (f.edge.server.as_str(), f.verdict))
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
            .or_insert_with(|| GraphScopes::new(seen_up_to(scopes, at)));
        graph.pick(&fx, &fy).map(|(scope, _)| scope.clone())
    }

    /// Both services sit in one scope: the edges between them there, judged, and whether either
    /// is a hub of it.
    fn in_scope(
        &self,
        key: &ScopeKey,
        (a, b): (&str, &str),
        (window_start, at): (i64, i64),
        baseline_end: i64,
    ) -> (Vec<Found>, bool) {
        let Some(scope) = self.scopes.get(key) else {
            return (vec![], false);
        };
        let hub = self
            .hubs
            .get(key)
            .is_some_and(|shape| shape.is_hub(a) || shape.is_hub(b));
        let found = scope
            .edges_between(a, b, at)
            .into_iter()
            .map(|edge| {
                let evidence = judge_edge(scope, edge, (window_start, at), baseline_end);
                let verdict = match evidence {
                    Some(_) => EdgeVerdict::Errors,
                    None => EdgeVerdict::NoEvidence,
                };
                Found {
                    edge: path_edge(scope, edge, evidence.into_iter().collect()),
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
            for edge in scope.edges_between(a, b, at) {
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

fn seen_up_to(scopes: &BTreeMap<ScopeKey, ScopeData>, at: i64) -> Vec<GraphEdge> {
    scopes
        .values()
        .flat_map(|scope| {
            let edges = scope.calls.iter().map(|e| (e, e.key.client.as_str()));
            let entries = scope.entries.iter().map(|e| (e, ENTRY_CLIENT));
            edges
                .chain(entries)
                .filter(|(e, _)| carried_in_day(&scope.grid, &e.calls, at))
                .map(|(e, client)| GraphEdge {
                    env: e.key.agent_env.clone(),
                    stream: e.key.trace_stream.clone(),
                    client: client.to_string(),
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

    use super::*;
    use crate::traces::service_graph::v4::slices::EdgeKey;

    const STREAM: &str = "traces";
    const MIN: i64 = 60_000_000;

    /// A Wednesday at noon.
    fn wednesday() -> i64 {
        Utc.with_ymd_and_hms(2026, 12, 9, 12, 0, 0)
            .unwrap()
            .timestamp_micros()
    }

    /// Two days ending at the view's end, the longest read.
    fn grid() -> Grid {
        Grid::spanning(wednesday() - 48 * 60 * MIN, wednesday())
    }

    fn steady(per_slice: f64) -> Vec<f64> {
        vec![per_slice; grid().len]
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
            calls,
        }
    }

    fn linker(
        calls: Vec<EdgeSeries>,
        failed: Vec<EdgeSeries>,
        hub_edges: Vec<GraphEdge>,
    ) -> Linker {
        let slices = EdgeSlices {
            grid: grid(),
            calls,
            failed,
            entries: vec![],
        };
        Linker::new(slices, hub_edges)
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
        let mut l = linker(checkout_calls_payments(), payments_fails(), vec![]);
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
        assert_eq!(edge.evidence[0].failed, 360);
        // the same pair asked the other way round gives the same answer
        assert_eq!(l.link(&payments, &checkout), Some(found));
    }

    #[test]
    fn errors_both_ways_make_the_pair_possibly_related() {
        let calls = vec![
            edge(STREAM, "checkout", "payments", steady(100.0)),
            edge(STREAM, "payments", "checkout", steady(100.0)),
        ];
        let failed = vec![
            edge(STREAM, "checkout", "payments", failing_hour(30.0)),
            edge(STREAM, "payments", "checkout", failing_hour(30.0)),
        ];
        let mut l = linker(calls, failed, vec![]);
        let (checkout, payments) = checkout_and_payments();
        let found = l.link(&checkout, &payments).unwrap();
        assert_eq!(found.cause, None);
        assert!(found.path.iter().all(|e| e.evidence.len() == 1));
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
        let calls = vec![
            edge(STREAM, "checkout", "payments", steady(100.0)),
            edge("other", "ledger", "payments", later),
        ];
        let failed = vec![edge(STREAM, "checkout", "payments", failed)];
        let mut l = linker(calls, failed, vec![]);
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
    fn entry_traffic_places_its_service_but_is_no_dependency() {
        // `payments` also runs in the other stream, where it only takes entry traffic
        let calls = vec![
            edge(STREAM, "checkout", "payments", steady(100.0)),
            edge("third", "user", "ledger", steady(100.0)),
        ];
        let failed = vec![
            edge(STREAM, "checkout", "payments", failing_hour(30.0)),
            edge("third", "user", "ledger", failing_hour(30.0)),
        ];
        let entries = vec![edge("other", "user", "payments", steady(50.0))];
        let slices = EdgeSlices {
            grid: grid(),
            calls,
            failed,
            entries,
        };
        let mut l = Linker::new(slices, vec![]);
        let (checkout, payments) = checkout_and_payments();
        let found = l.link(&checkout, &payments).unwrap();
        assert_eq!(found.cause, None);
        assert!(found.path.iter().all(|e| e.evidence.is_empty()));
        // a service named like the entry client is placed by its own calls alone
        let user = incident("user-inc", "user", 30);
        let ledger = incident("ledger-inc", "ledger", 20);
        let found = l.link(&user, &ledger).unwrap();
        assert_eq!(found.cause.as_deref(), Some("ledger-inc"));
        assert!(l.link(&user, &payments).is_none());
    }

    #[test]
    fn an_edge_with_no_evidence_is_possibly_related() {
        let mut l = linker(checkout_calls_payments(), vec![], vec![]);
        let (checkout, payments) = checkout_and_payments();
        let found = l.link(&checkout, &payments).unwrap();
        assert_eq!(found.cause, None);
        assert_eq!(found.path.len(), 1);
        assert!(found.path[0].evidence.is_empty());
    }

    #[test]
    fn no_edge_between_the_services_gives_no_link() {
        let mut l = linker(checkout_calls_payments(), vec![], vec![]);
        let checkout = incident("a", "checkout", 30);
        assert!(l.link(&checkout, &incident("b", "ledger", 20)).is_none());
        assert!(l.link(&checkout, &incident("c", "checkout", 20)).is_none());
        let mut unplaced = incident("d", "payments", 20);
        unplaced.service = None;
        assert!(l.link(&checkout, &unplaced).is_none());
    }

    #[test]
    fn a_dependency_with_no_calls_in_the_day_before_the_evidence_ends_does_not_link() {
        let mut calls = vec![0.0; grid().len];
        let n = calls.len();
        // the last calls ended 25 hours before the view's end
        calls[n - 301..n - 300].fill(40.0);
        let mut l = linker(
            vec![edge(STREAM, "checkout", "payments", calls)],
            vec![],
            vec![],
        );
        let (checkout, payments) = checkout_and_payments();
        assert!(l.link(&checkout, &payments).is_none());
    }

    #[test]
    fn a_hub_at_either_end_needs_evidence() {
        let (checkout, payments) = checkout_and_payments();
        let hub_edges = callers_of("payments", 6);
        let mut quiet = linker(checkout_calls_payments(), vec![], hub_edges.clone());
        assert!(quiet.link(&checkout, &payments).is_none());
        let mut failing = linker(checkout_calls_payments(), payments_fails(), hub_edges);
        let found = failing
            .link(&checkout, &payments)
            .expect("errors link a hub");
        assert_eq!(found.cause.as_deref(), Some("payments-inc"));
    }

    #[test]
    fn a_service_in_two_trace_streams_is_possibly_related_whatever_the_errors() {
        let calls = vec![
            edge(STREAM, "checkout", "payments", steady(100.0)),
            edge("other", "checkout", "payments", steady(100.0)),
        ];
        let failed = vec![edge(STREAM, "checkout", "payments", failing_hour(30.0))];
        let mut l = linker(calls, failed, vec![]);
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
        let mut l = linker(vec![prod, stage], vec![failed], vec![]);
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
        let mut l = linker(vec![prod, stage], vec![], vec![]);
        let (mut checkout, mut payments) = checkout_and_payments();
        assert!(l.link(&checkout, &payments).is_some());
        checkout.environment = Some("prod".to_string());
        payments.environment = Some("prod".to_string());
        assert!(l.link(&checkout, &payments).is_none());
        checkout.environment = None;
        assert!(l.link(&checkout, &payments).is_none());
    }

    #[test]
    fn a_cluster_on_one_incident_only_caps_the_link_at_possibly_related() {
        let mut l = linker(checkout_calls_payments(), payments_fails(), vec![]);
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
    fn evidence_after_the_later_onset_plus_half_an_hour_is_not_read() {
        // both incidents opened three hours ago; the failures are in the last hour
        let mut l = linker(checkout_calls_payments(), payments_fails(), vec![]);
        let (checkout, payments) = (
            incident("checkout-inc", "checkout", 190),
            incident("payments-inc", "payments", 180),
        );
        let found = l.link(&checkout, &payments).unwrap();
        assert_eq!(found.cause, None);
        assert!(found.path[0].evidence.is_empty());
    }

    /// The pair of a checkout incident 20 minutes ago and a payments one `hours` before, with
    /// payments failing 30% of its calls since `failing_hours` ago.
    fn older_payments(hours: i64, failing_hours: usize) -> Option<PairLink> {
        let mut failed = vec![0.0; grid().len];
        let n = failed.len();
        failed[n - failing_hours * 12..].fill(30.0);
        let calls = checkout_calls_payments();
        let mut l = linker(
            calls,
            vec![edge(STREAM, "checkout", "payments", failed)],
            vec![],
        );
        let payments = incident("payments-inc", "payments", hours * 60);
        l.link(&incident("checkout-inc", "checkout", 20), &payments)
    }

    #[test]
    fn a_cause_failing_since_its_onset_long_before_still_links() {
        let found = older_payments(16, 16).expect("its day before the onset was healthy");
        assert_eq!(found.cause.as_deref(), Some("payments-inc"));
    }

    #[test]
    fn a_cause_that_fails_as_much_every_day_does_not_link() {
        assert!(older_payments(16, 48).is_none());
    }

    #[test]
    fn a_cause_whose_day_before_the_onset_was_not_read_gets_no_direction() {
        // an onset 30 hours back puts that day's start 54.5 hours back, past the read
        assert!(older_payments(30, 30).is_none());
        assert!(older_payments(23, 23).is_some());
    }

    #[test]
    fn an_incident_left_open_for_days_links_only_as_a_likely_cause() {
        let old = incident("old-inc", "checkout", 330);
        let payments = incident("payments-inc", "payments", 20);
        let mut quiet = linker(checkout_calls_payments(), vec![], vec![]);
        assert!(quiet.link(&old, &payments).is_none());
        let failed = vec![edge(STREAM, "checkout", "payments", failing_hour(40.0))];
        let mut failing = linker(checkout_calls_payments(), failed, vec![]);
        let found = failing.link(&old, &payments).unwrap();
        assert_eq!(found.cause.as_deref(), Some("payments-inc"));
        let mut resolved = old.clone();
        resolved.unresolved = false;
        resolved.resolved_at = Some(wednesday() - 300 * MIN);
        assert!(quiet.link(&resolved, &payments).is_some());
    }
}
