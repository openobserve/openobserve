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

//! The rules that decide which incidents are compared and what a pair's evidence amounts to.
//! Plain data in, plain data out; the reads live in `job.rs`.

use std::collections::HashSet;

use infra::table::alert_incident_links::IncidentSummary;

pub const MICROS_PER_MINUTE: i64 = 60_000_000;
const FOUR_HOURS: i64 = 240 * MICROS_PER_MINUTE;
/// A resolved incident stays a candidate this long.
pub const RESOLVED_GRACE: i64 = 30 * MICROS_PER_MINUTE;
const EVIDENCE_PAD: i64 = 30 * MICROS_PER_MINUTE;
const MAX_CANDIDATES: usize = 200;

const SERVICE_KEY: &str = "service";
const CLUSTER_KEY: &str = "k8s-cluster";
const NAMESPACE_KEY: &str = "k8s-namespace";
const ENVIRONMENT_KEY: &str = "environment";

/// An ops incident as the linker reads it.
#[derive(Clone, Debug, PartialEq)]
pub struct LinkIncident {
    pub id: String,
    pub onset: i64,
    pub unresolved: bool,
    pub resolved_at: Option<i64>,
    pub service: Option<String>,
    pub cluster: Option<String>,
    pub namespace: Option<String>,
    pub environment: Option<String>,
}

impl LinkIncident {
    pub fn new(row: &IncidentSummary) -> Self {
        let value = |key: &str| {
            row.group_values
                .get(key)
                .and_then(|v| v.as_str())
                .filter(|v| !v.is_empty())
                .map(str::to_string)
        };
        Self {
            id: row.id.clone(),
            onset: row.first_alert_at,
            unresolved: row.status != "resolved",
            resolved_at: row.resolved_at,
            service: value(SERVICE_KEY),
            cluster: value(CLUSTER_KEY),
            namespace: value(NAMESPACE_KEY),
            environment: value(ENVIRONMENT_KEY),
        }
    }
}

/// What two incidents' location fields allow.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LocationRule {
    Clear,
    /// Only one carries a cluster, and an edge cannot show which cluster its calls ran in.
    PossiblyRelatedAtMost,
    Never,
}

/// Which end of an edge the evidence names as the cause.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cause {
    /// The called service fails, or stopped answering.
    Server,
    /// The caller stopped sending.
    Client,
}

/// What the evidence on one edge points to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EdgeVerdict {
    NoEvidence,
    Undirected,
    Directed(Cause),
}

/// What the evidence on all the edges between two services points to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PairVerdict {
    NoEvidence,
    /// Evidence with no direction, or pointing both ways.
    Undirected,
    /// All of it names this service as the cause.
    Directed(String),
}

/// What the result table gives a pair.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// The service whose incident is the cause.
    LikelyCause(String),
    PossiblyRelated,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Limits {
    /// Either end is a hub of its scope.
    pub hub: bool,
    pub location: Option<LocationRule>,
    /// The earlier incident is unresolved and opened over 4 hours before the later one.
    pub older_open: bool,
}

pub fn location_rule(a: &LinkIncident, b: &LinkIncident) -> LocationRule {
    let differs =
        |x: &Option<String>, y: &Option<String>| matches!((x, y), (Some(x), Some(y)) if x != y);
    if differs(&a.cluster, &b.cluster)
        || differs(&a.namespace, &b.namespace)
        || differs(&a.environment, &b.environment)
    {
        return LocationRule::Never;
    }
    if a.cluster.is_some() != b.cluster.is_some() {
        return LocationRule::PossiblyRelatedAtMost;
    }
    LocationRule::Clear
}

/// Placed, live incidents within 4 hours of `n`'s onset (older if unresolved), newest 200, and
/// every incident already linked to `n`.
pub fn candidates<'a>(
    n: &LinkIncident,
    pool: &'a [LinkIncident],
    linked: &HashSet<String>,
    now: i64,
) -> Vec<&'a LinkIncident> {
    let placed_other = |m: &&LinkIncident| m.id != n.id && m.service.is_some();
    let eligible = |m: &&LinkIncident| {
        let live = m.unresolved || m.resolved_at.is_some_and(|at| at >= now - RESOLVED_GRACE);
        let near = (m.onset - n.onset).abs() <= FOUR_HOURS;
        let older_open = m.unresolved && m.onset < n.onset - FOUR_HOURS;
        live && (near || older_open)
    };
    let mut tried: Vec<&LinkIncident> = pool
        .iter()
        .filter(|_| n.service.is_some())
        .filter(placed_other)
        .filter(eligible)
        .collect();
    tried.sort_by(|a, b| b.onset.cmp(&a.onset).then_with(|| a.id.cmp(&b.id)));
    tried.truncate(MAX_CANDIDATES);
    let already: Vec<&LinkIncident> = pool
        .iter()
        .filter(|m| m.id != n.id && linked.contains(&m.id))
        .filter(|m| !tried.iter().any(|t| t.id == m.id))
        .collect();
    tried.extend(already);
    tried
}

/// The span the evidence is read over, before the rollup's processed time cuts its end:
/// `[max(earlier onset, later onset - 4 h) - 30 min, later onset + 30 min]`.
pub fn evidence_window(a: &LinkIncident, b: &LinkIncident) -> (i64, i64) {
    let (earlier, later) = (a.onset.min(b.onset), a.onset.max(b.onset));
    let start = earlier.max(later - FOUR_HOURS) - EVIDENCE_PAD;
    (start, later + EVIDENCE_PAD)
}

/// Whether `earlier` is an unresolved incident that opened more than 4 hours before `later`.
pub fn is_older_open(a: &LinkIncident, b: &LinkIncident) -> bool {
    let (earlier, later) = if a.onset <= b.onset { (a, b) } else { (b, a) };
    earlier.unresolved && later.onset - earlier.onset > FOUR_HOURS
}

/// Edges as `(client, server, verdict)`; errors already took precedence over silence on each.
pub fn pair_verdict(edges: &[(&str, &str, EdgeVerdict)]) -> PairVerdict {
    let mut cause: Option<&str> = None;
    let mut seen = false;
    for (client, server, verdict) in edges {
        let named = match verdict {
            EdgeVerdict::NoEvidence => continue,
            EdgeVerdict::Undirected => return PairVerdict::Undirected,
            EdgeVerdict::Directed(Cause::Server) => *server,
            EdgeVerdict::Directed(Cause::Client) => *client,
        };
        seen = true;
        match cause {
            Some(other) if other != named => return PairVerdict::Undirected,
            _ => cause = Some(named),
        }
    }
    match (seen, cause) {
        (true, Some(service)) => PairVerdict::Directed(service.to_string()),
        _ => PairVerdict::NoEvidence,
    }
}

/// A likely cause needs directed evidence; possibly related needs only the edge, and never has
/// a hub at an end. An incident left open for days is only ever linked as a likely cause.
pub fn outcome(verdict: &PairVerdict, limits: Limits) -> Option<Outcome> {
    let capped = limits.location == Some(LocationRule::PossiblyRelatedAtMost);
    if let (PairVerdict::Directed(cause), false) = (verdict, capped) {
        return Some(Outcome::LikelyCause(cause.clone()));
    }
    (!limits.hub && !limits.older_open).then_some(Outcome::PossiblyRelated)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000_000_000;
    const MIN: i64 = MICROS_PER_MINUTE;

    fn incident(id: &str, service: Option<&str>, onset_ago_min: i64) -> LinkIncident {
        LinkIncident {
            id: id.to_string(),
            onset: NOW - onset_ago_min * MIN,
            unresolved: true,
            resolved_at: None,
            service: service.map(str::to_string),
            cluster: None,
            namespace: None,
            environment: None,
        }
    }

    fn resolved(mut i: LinkIncident, ago_min: i64) -> LinkIncident {
        i.unresolved = false;
        i.resolved_at = Some(NOW - ago_min * MIN);
        i
    }

    fn ids(found: &[&LinkIncident]) -> Vec<String> {
        found.iter().map(|i| i.id.clone()).collect()
    }

    fn summary(group_values: serde_json::Value, status: &str) -> IncidentSummary {
        IncidentSummary {
            id: "i".to_string(),
            status: status.to_string(),
            severity: "P2".to_string(),
            title: None,
            group_values,
            first_alert_at: 5,
            last_alert_at: 6,
            resolved_at: None,
        }
    }

    #[test]
    fn an_incident_reads_its_service_and_locations_from_its_key() {
        let row = summary(
            serde_json::json!({"service": "payments", "k8s-cluster": "c1", "environment": ""}),
            "acknowledged",
        );
        let i = LinkIncident::new(&row);
        assert_eq!(i.service.as_deref(), Some("payments"));
        assert_eq!(i.cluster.as_deref(), Some("c1"));
        assert_eq!((i.namespace, i.environment), (None, None));
        assert!(i.unresolved);
        let none = LinkIncident::new(&summary(serde_json::json!({}), "resolved"));
        assert_eq!((none.service, none.unresolved), (None, false));
    }

    #[test]
    fn keys_naming_different_locations_never_link() {
        let mut a = incident("a", Some("x"), 0);
        let mut b = incident("b", Some("y"), 0);
        a.namespace = Some("prod".to_string());
        b.namespace = Some("stage".to_string());
        assert_eq!(location_rule(&a, &b), LocationRule::Never);
        b.namespace = Some("prod".to_string());
        a.environment = Some("eu".to_string());
        b.environment = Some("us".to_string());
        assert_eq!(location_rule(&a, &b), LocationRule::Never);
        b.environment = None;
        assert_eq!(location_rule(&a, &b), LocationRule::Clear);
    }

    #[test]
    fn a_cluster_on_one_key_only_caps_the_pair_at_possibly_related() {
        let mut a = incident("a", Some("x"), 0);
        let mut b = incident("b", Some("y"), 0);
        a.cluster = Some("c1".to_string());
        assert_eq!(location_rule(&a, &b), LocationRule::PossiblyRelatedAtMost);
        b.cluster = Some("c1".to_string());
        assert_eq!(location_rule(&a, &b), LocationRule::Clear);
        b.cluster = Some("c2".to_string());
        assert_eq!(location_rule(&a, &b), LocationRule::Never);
    }

    #[test]
    fn candidates_are_other_placed_live_incidents_near_in_onset() {
        let n = incident("n", Some("checkout"), 10);
        let pool = vec![
            incident("near", Some("payments"), 60),
            incident("far_but_closed_to_n", Some("db"), 10 + 240),
            incident("too_old_unresolved", Some("old"), 10 + 241),
            resolved(incident("resolved_recently", Some("r1"), 90), 29),
            resolved(incident("resolved_long_ago", Some("r2"), 90), 31),
            incident("no_service", None, 5),
            incident("n", Some("checkout"), 10),
        ];
        let found = candidates(&n, &pool, &HashSet::new(), NOW);
        let mut got = ids(&found);
        got.sort();
        assert_eq!(
            got,
            [
                "far_but_closed_to_n",
                "near",
                "resolved_recently",
                "too_old_unresolved"
            ]
        );
    }

    #[test]
    fn an_incident_with_no_service_is_tried_only_against_its_links() {
        let mut n = incident("n", Some("checkout"), 10);
        n.service = None;
        let pool = vec![
            incident("near", Some("payments"), 20),
            incident("old", Some("db"), 30),
        ];
        assert!(candidates(&n, &pool, &HashSet::new(), NOW).is_empty());
        let linked: HashSet<String> = ["old".to_string()].into();
        assert_eq!(ids(&candidates(&n, &pool, &linked, NOW)), ["old"]);
    }

    #[test]
    fn a_resolved_incident_older_than_four_hours_is_not_a_candidate() {
        let n = incident("n", Some("checkout"), 10);
        let pool = vec![resolved(incident("old", Some("db"), 10 + 300), 5)];
        assert!(candidates(&n, &pool, &HashSet::new(), NOW).is_empty());
    }

    #[test]
    fn only_the_newest_two_hundred_are_tried_and_linked_ones_always_are() {
        let n = incident("n", Some("checkout"), 0);
        let mut pool: Vec<LinkIncident> = (0..250)
            .map(|i| incident(&format!("c{i:03}"), Some("s"), 1 + i))
            .collect();
        // the oldest by onset, a resolved one outside the grace, and one with no service
        let linked_closed = resolved(incident("closed", Some("s"), 100), 120);
        pool.push(linked_closed);
        pool.push(incident("unplaced", None, 3));
        let linked: HashSet<String> = ["c249", "closed"].map(String::from).into();
        let found = ids(&candidates(&n, &pool, &linked, NOW));
        assert_eq!(found.len(), 202);
        let has = |id: &str| found.iter().any(|f| f == id);
        assert!(has("c199") && !has("c200"));
        assert!(has("c249") && has("closed"));
        assert!(!has("unplaced"));
    }

    #[test]
    fn the_evidence_window_runs_from_the_later_onset_back_at_most_four_hours() {
        let at = |ago: i64| incident("x", Some("s"), ago);
        // close together: from the earlier onset
        let (start, end) = evidence_window(&at(50), &at(20));
        assert_eq!((start, end), (NOW - 80 * MIN, NOW - 20 * MIN + 30 * MIN));
        // far apart: no further back than 4 h before the later onset
        let (start, _) = evidence_window(&at(600), &at(20));
        assert_eq!(start, NOW - 20 * MIN - 240 * MIN - 30 * MIN);
    }

    #[test]
    fn an_older_unresolved_incident_is_told_apart_from_a_near_or_resolved_one() {
        let later = incident("l", Some("s"), 10);
        assert!(is_older_open(&incident("e", Some("s"), 10 + 241), &later));
        assert!(!is_older_open(&incident("e", Some("s"), 10 + 239), &later));
        assert!(!is_older_open(
            &resolved(incident("e", Some("s"), 10 + 300), 5),
            &later
        ));
    }

    #[test]
    fn evidence_that_all_names_one_service_directs_the_pair() {
        use Cause::{Client, Server};
        use EdgeVerdict::{Directed, NoEvidence, Undirected};
        let verdict = |edges: &[(&str, &str, EdgeVerdict)]| pair_verdict(edges);
        assert_eq!(verdict(&[("p", "s", NoEvidence)]), PairVerdict::NoEvidence);
        assert_eq!(
            verdict(&[("p", "s", Directed(Server))]),
            PairVerdict::Directed("s".into())
        );
        assert_eq!(
            verdict(&[("p", "s", Directed(Client))]),
            PairVerdict::Directed("p".into())
        );
        // calls both ways, both blaming the same service
        assert_eq!(
            verdict(&[("p", "s", Directed(Server)), ("s", "p", Directed(Client))]),
            PairVerdict::Directed("s".into())
        );
        // blaming each other, and a directed edge beside an undirected one
        assert_eq!(
            verdict(&[("p", "s", Directed(Server)), ("s", "p", Directed(Server))]),
            PairVerdict::Undirected
        );
        assert_eq!(
            verdict(&[("p", "s", Directed(Server)), ("s", "p", Undirected)]),
            PairVerdict::Undirected
        );
        assert_eq!(
            verdict(&[("p", "s", Directed(Server)), ("s", "p", NoEvidence)]),
            PairVerdict::Directed("s".into())
        );
    }

    #[test]
    fn the_result_table_never_makes_a_possibly_related_link_with_a_hub() {
        let directed = PairVerdict::Directed("s".into());
        let hub = Limits {
            hub: true,
            ..Default::default()
        };
        assert_eq!(
            outcome(&directed, hub),
            Some(Outcome::LikelyCause("s".into()))
        );
        for verdict in [PairVerdict::NoEvidence, PairVerdict::Undirected] {
            assert_eq!(outcome(&verdict, hub), None);
            assert_eq!(
                outcome(&verdict, Limits::default()),
                Some(Outcome::PossiblyRelated)
            );
        }
    }

    #[test]
    fn a_one_sided_cluster_turns_a_likely_cause_into_possibly_related() {
        let directed = PairVerdict::Directed("s".into());
        let capped = Limits {
            location: Some(LocationRule::PossiblyRelatedAtMost),
            ..Default::default()
        };
        assert_eq!(outcome(&directed, capped), Some(Outcome::PossiblyRelated));
        let hub_too = Limits {
            hub: true,
            ..capped
        };
        assert_eq!(outcome(&directed, hub_too), None);
    }

    #[test]
    fn an_incident_open_for_days_is_only_linked_as_a_likely_cause() {
        let old = Limits {
            older_open: true,
            ..Default::default()
        };
        assert_eq!(outcome(&PairVerdict::NoEvidence, old), None);
        assert_eq!(outcome(&PairVerdict::Undirected, old), None);
        assert_eq!(
            outcome(&PairVerdict::Directed("s".into()), old),
            Some(Outcome::LikelyCause("s".into()))
        );
    }
}
