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

//! The links as a viewer sees them: on an incident's detail and among the map's incidents. A
//! link rests on trace data, so a viewer sees it only if they can read every stream it names.

use std::{collections::HashSet, future::Future, str::FromStr};

use config::meta::alerts::{
    incident_links::{
        DetailLink, IncidentLinkView, IncidentOverlay, LinkRelation, MapIncident, NotOnGraph,
        NotOnGraphReason,
    },
    incidents::{IncidentSeverity, IncidentStatus},
};
use infra::table::{
    alert_incident_links::{self, IncidentSummary},
    entity::alert_incident_links as link_rows,
};

/// The newest incidents the map lists; the rest are counted.
const OVERLAY_MAX: u64 = 500;
/// Rows read per page while looking for the incidents on the named services.
const NEAR_PAGE: u64 = 500;
/// Most rows read while looking for the incidents on the named services.
const NEAR_MAX_ROWS: u64 = 10_000;

/// The incidents active in a window as the Incidents list shows them, newest first, and how many
/// were active in all.
pub struct Listed {
    pub rows: Vec<IncidentSummary>,
    pub total: u64,
}

/// With `near`, only the incidents on those services, read newest first until the cap or
/// `NEAR_MAX_ROWS` rows are reached; `total` is what was listed.
pub async fn listed_in_window(
    org: &str,
    window: (i64, i64),
    near: Option<&[String]>,
) -> anyhow::Result<Listed> {
    let Some(near) = near else {
        let (rows, total) = alert_incident_links::active_between(org, window, OVERLAY_MAX).await?;
        return Ok(Listed { rows, total });
    };
    let rows = collect_near(org, near, |after| async move {
        let cursor = after
            .as_ref()
            .map(|(onset, id): &(i64, String)| (*onset, id.as_str()));
        Ok(alert_incident_links::active_page(org, window, cursor, NEAR_PAGE).await?)
    })
    .await?;
    Ok(Listed {
        total: rows.len() as u64,
        rows,
    })
}

/// The services the listed incidents name.
pub fn services_of(listed: &Listed) -> Vec<String> {
    let names: std::collections::BTreeSet<String> =
        listed.rows.iter().filter_map(service_of).collect();
    names.into_iter().collect()
}

/// Incidents on `nodes`, the links among them that `readable` allows, and the rest with why.
/// `narrowed` is a request with an explicit `around`, whose listing has nothing beyond it.
pub async fn overlay(
    org: &str,
    listed: Listed,
    nodes: &HashSet<&str>,
    readable: Option<&[String]>,
    narrowed: bool,
) -> anyhow::Result<IncidentOverlay> {
    let more = more_beyond(&listed, narrowed);
    let (incidents, not_on_graph) = place(&listed.rows, nodes);
    let ids: Vec<String> = incidents.iter().map(|i| i.id.clone()).collect();
    let stored = alert_incident_links::among(org, &ids).await?;
    Ok(IncidentOverlay {
        incidents,
        more,
        links: visible(&stored, readable),
        not_on_graph,
    })
}

/// The links of one incident with the incidents on their other end, for a viewer who may read
/// `readable` trace streams.
pub async fn detail_links(
    org: &str,
    incident_id: &str,
    readable: Option<&[String]>,
) -> anyhow::Result<Vec<DetailLink>> {
    let stored = alert_incident_links::of_incident(org, incident_id).await?;
    let views = visible(&stored, readable);
    let others: Vec<String> = views
        .iter()
        .map(|view| other_end(view, incident_id).to_string())
        .collect();
    let found = alert_incident_links::ops_by_ids(org, &others).await?;
    let mut links: Vec<DetailLink> = views
        .into_iter()
        .filter_map(|link| {
            let other = other_end(&link, incident_id);
            let incident = found
                .iter()
                .find(|row| row.id == other)
                .and_then(map_incident)?;
            Some(DetailLink {
                incident,
                relation: DetailLink::relation_of(&link, incident_id),
                link,
            })
        })
        .collect();
    links.sort_by_key(|l| {
        (
            relation_rank(l.relation),
            std::cmp::Reverse(l.link.updated_at),
            l.incident.id.clone(),
        )
    });
    Ok(links)
}

/// Splits the incidents into those on a node, by service name, and those that are not, newest
/// first as given.
pub fn place(
    rows: &[IncidentSummary],
    nodes: &HashSet<&str>,
) -> (Vec<MapIncident>, Vec<NotOnGraph>) {
    let mut placed = Vec::new();
    let mut apart = Vec::new();
    for row in rows {
        let Some(incident) = map_incident(row) else {
            continue;
        };
        match incident.service.as_deref() {
            Some(service) if nodes.contains(service) => placed.push(incident),
            Some(_) => apart.push(NotOnGraph {
                incident,
                reason: NotOnGraphReason::NotInGraph,
            }),
            None => apart.push(NotOnGraph {
                incident,
                reason: NotOnGraphReason::NoService,
            }),
        }
    }
    (placed, apart)
}

/// The live links among `stored` whose every named trace stream the viewer can read; `None`
/// means they can read them all.
pub fn visible(stored: &[link_rows::Model], readable: Option<&[String]>) -> Vec<IncidentLinkView> {
    stored
        .iter()
        .filter_map(|row| {
            IncidentLinkView::from_stored(
                (&row.incident_a, &row.incident_b),
                &row.direction,
                &row.path,
                row.updated_at,
            )
        })
        .filter(|view| {
            readable
                .is_none_or(|streams| view.trace_streams().all(|s| streams.iter().any(|r| r == s)))
        })
        .collect()
}

pub fn map_incident(row: &IncidentSummary) -> Option<MapIncident> {
    Some(MapIncident {
        id: row.id.clone(),
        title: row.title.clone(),
        status: IncidentStatus::from_str(&row.status).ok()?,
        severity: IncidentSeverity::from_str(&row.severity).ok()?,
        service: service_of(row),
        first_alert_at: row.first_alert_at,
        last_alert_at: row.last_alert_at,
        resolved_at: row.resolved_at,
    })
}

fn more_beyond(listed: &Listed, narrowed: bool) -> u64 {
    if narrowed {
        0
    } else {
        listed.total.saturating_sub(listed.rows.len() as u64)
    }
}

/// Pages from `fetch`, each after the last row of the one before, until the cap of incidents on
/// `near` is found, the window has no more, or `NEAR_MAX_ROWS` rows are read.
async fn collect_near<F, Fut>(
    org: &str,
    near: &[String],
    fetch: F,
) -> anyhow::Result<Vec<IncidentSummary>>
where
    F: Fn(Option<(i64, String)>) -> Fut,
    Fut: Future<Output = anyhow::Result<Vec<IncidentSummary>>>,
{
    let mut found = Vec::new();
    let mut after = None;
    let mut read = 0;
    loop {
        let page = fetch(after).await?;
        let last_page = (page.len() as u64) < NEAR_PAGE;
        read += page.len() as u64;
        after = page.last().map(|r| (r.first_alert_at, r.id.clone()));
        found.extend(
            page.into_iter()
                .filter(|r| service_of(r).is_some_and(|s| near.contains(&s))),
        );
        if last_page || found.len() >= OVERLAY_MAX as usize {
            found.truncate(OVERLAY_MAX as usize);
            return Ok(found);
        }
        if read >= NEAR_MAX_ROWS {
            log::warn!("[INCIDENTS] org {org}: incident listing stopped at {NEAR_MAX_ROWS} rows");
            return Ok(found);
        }
    }
}

fn service_of(row: &IncidentSummary) -> Option<String> {
    row.group_values
        .get("service")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn other_end<'a>(view: &'a IncidentLinkView, own: &str) -> &'a str {
    if view.from == own {
        &view.to
    } else {
        &view.from
    }
}

fn relation_rank(relation: LinkRelation) -> u8 {
    match relation {
        LinkRelation::CausedBy => 0,
        LinkRelation::Causing => 1,
        LinkRelation::Related => 2,
    }
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::incident_links::LinkKind;

    use super::*;

    fn row(id: &str, service: Option<&str>, first: i64) -> IncidentSummary {
        IncidentSummary {
            id: id.to_string(),
            status: "open".to_string(),
            severity: "P2".to_string(),
            title: Some(format!("{id} title")),
            group_values: service
                .map_or(serde_json::json!({}), |s| serde_json::json!({"service": s})),
            first_alert_at: first,
            last_alert_at: first + 5,
            resolved_at: None,
        }
    }

    fn path(streams: &[&str]) -> String {
        let edges: Vec<_> = streams
            .iter()
            .map(|s| {
                serde_json::json!({
                    "client": "a", "server": "b", "trace_stream": s, "evidence": []
                })
            })
            .collect();
        serde_json::to_string(&edges).unwrap()
    }

    fn stored(a: &str, b: &str, direction: &str, streams: &[&str]) -> link_rows::Model {
        link_rows::Model {
            org_id: "acme".to_string(),
            incident_a: a.to_string(),
            incident_b: b.to_string(),
            direction: direction.to_string(),
            path: path(streams),
            created_at: 1,
            updated_at: 2,
        }
    }

    #[test]
    fn an_incident_is_placed_by_service_name_on_the_graphs_nodes() {
        let nodes: HashSet<&str> = ["checkout", "payments"].into();
        let rows = [
            row("on", Some("payments"), 30),
            row("elsewhere", Some("ledger"), 20),
            row("none", None, 10),
        ];
        let (placed, apart) = place(&rows, &nodes);
        assert_eq!(
            placed.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(),
            ["on"]
        );
        let reasons: Vec<_> = apart
            .iter()
            .map(|a| (a.incident.id.as_str(), a.reason))
            .collect();
        assert_eq!(
            reasons,
            [
                ("elsewhere", NotOnGraphReason::NotInGraph),
                ("none", NotOnGraphReason::NoService)
            ]
        );
    }

    /// Pages `rows`, newest first, as the database does, and counts the pages read.
    async fn near_of(
        rows: &[IncidentSummary],
        near: &[String],
    ) -> (Vec<IncidentSummary>, std::cell::Cell<usize>) {
        let pages = std::cell::Cell::new(0);
        let counter = &pages;
        let found = collect_near("org", near, |after| async move {
            counter.set(counter.get() + 1);
            let start = after.map_or(0, |(_, id)| {
                rows.iter().position(|r| r.id == id).unwrap() + 1
            });
            Ok(rows[start..]
                .iter()
                .take(NEAR_PAGE as usize)
                .cloned()
                .collect())
        })
        .await
        .unwrap();
        (found, pages)
    }

    #[tokio::test]
    async fn an_incident_on_the_named_services_survives_hundreds_of_newer_ones_elsewhere() {
        let mut rows: Vec<IncidentSummary> = (0..1_200)
            .map(|i| row(&format!("new{i}"), Some("ledger"), 10_000 - i))
            .collect();
        rows.push(row("focal", Some("payments"), 5));
        rows.push(row("none", None, 4));
        let near = ["payments".to_string(), "checkout".to_string()];
        let (found, pages) = near_of(&rows, &near).await;
        let ids: Vec<_> = found.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["focal"]);
        assert_eq!(pages.get(), 3);
    }

    #[tokio::test]
    async fn the_named_services_incidents_are_capped_newest_first_and_reading_stops_there() {
        let rows: Vec<IncidentSummary> = (0..OVERLAY_MAX as i64 * 5)
            .map(|i| row(&format!("i{i}"), Some("payments"), 10_000 - i))
            .collect();
        let (found, pages) = near_of(&rows, &["payments".to_string()]).await;
        assert_eq!(found.len() as u64, OVERLAY_MAX);
        assert_eq!(found[0].id, "i0");
        assert_eq!(pages.get(), 1, "the later pages are never read");
    }

    #[tokio::test]
    async fn a_scan_with_no_match_stops_after_twenty_pages() {
        let rows: Vec<IncidentSummary> = (0..NEAR_MAX_ROWS as i64 * 2)
            .map(|i| row(&format!("i{i}"), Some("ledger"), 100_000 - i))
            .collect();
        let (found, pages) = near_of(&rows, &["payments".to_string()]).await;
        assert!(found.is_empty());
        assert_eq!(pages.get() as u64, NEAR_MAX_ROWS / NEAR_PAGE);
    }

    #[test]
    fn nothing_is_beyond_a_listing_narrowed_by_an_explicit_around() {
        let listed = Listed {
            rows: vec![row("a", Some("payments"), 1)],
            total: 700,
        };
        assert_eq!(more_beyond(&listed, false), 699);
        assert_eq!(more_beyond(&listed, true), 0);
    }

    #[test]
    fn a_map_incident_carries_what_the_contract_names() {
        let mut r = row("i", Some("payments"), 30);
        r.resolved_at = Some(99);
        r.status = "resolved".to_string();
        let incident = map_incident(&r).unwrap();
        assert_eq!(incident.service.as_deref(), Some("payments"));
        assert_eq!(incident.status, IncidentStatus::Resolved);
        assert_eq!((incident.first_alert_at, incident.last_alert_at), (30, 35));
        assert_eq!(incident.resolved_at, Some(99));
        r.severity = "P9".to_string();
        assert!(map_incident(&r).is_none());
    }

    #[test]
    fn the_services_the_overlay_narrows_the_read_to_are_distinct_and_sorted() {
        let listed = Listed {
            rows: vec![
                row("1", Some("b"), 3),
                row("2", Some("a"), 2),
                row("3", Some("b"), 1),
                row("4", None, 0),
            ],
            total: 4,
        };
        assert_eq!(services_of(&listed), ["a", "b"]);
    }

    #[test]
    fn a_withdrawn_link_is_never_shown() {
        let links = [
            stored("a", "b", "withdrawn", &["t"]),
            stored("a", "c", "none", &["t"]),
        ];
        let views = visible(&links, None);
        assert_eq!(views.len(), 1);
        assert_eq!(
            (views[0].to.as_str(), views[0].kind),
            ("c", LinkKind::PossiblyRelated)
        );
    }

    #[test]
    fn a_viewer_sees_a_link_only_if_they_can_read_every_stream_in_its_path() {
        let links = [
            stored("a", "b", "a_to_b", &["t1"]),
            stored("a", "c", "a_to_b", &["t1", "t2"]),
            stored("a", "d", "a_to_b", &["t2"]),
        ];
        let only_t1 = vec!["t1".to_string()];
        let seen = |readable: Option<&[String]>| -> Vec<String> {
            visible(&links, readable)
                .into_iter()
                .map(|v| v.to)
                .collect()
        };
        assert_eq!(seen(None), ["b", "c", "d"]);
        assert_eq!(seen(Some(&only_t1)), ["b"]);
        assert!(seen(Some(&[])).is_empty());
        let both = vec!["t1".to_string(), "t2".to_string()];
        assert_eq!(seen(Some(&both)), ["b", "c", "d"]);
    }

    #[test]
    fn the_other_end_of_a_link_is_the_incident_that_is_not_the_viewed_one() {
        let view = visible(&[stored("a", "b", "b_to_a", &["t"])], None).remove(0);
        assert_eq!(other_end(&view, "a"), "b");
        assert_eq!(other_end(&view, "b"), "a");
        assert_eq!(DetailLink::relation_of(&view, "a"), LinkRelation::CausedBy);
    }

    #[test]
    fn detail_links_list_causes_first_then_effects_then_related() {
        assert!(relation_rank(LinkRelation::CausedBy) < relation_rank(LinkRelation::Causing));
        assert!(relation_rank(LinkRelation::Causing) < relation_rank(LinkRelation::Related));
    }
}
