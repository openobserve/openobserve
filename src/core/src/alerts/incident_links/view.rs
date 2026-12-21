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

//! The links as a viewer sees them, on an incident's detail and on the map; a viewer sees a link
//! only if they can read every trace and metric stream it names.

use std::{collections::HashSet, future::Future};

use config::meta::alerts::incident_links::DetailLink;
use infra::table::alert_incident_links::{self, IncidentSummary};
use o2_enterprise::enterprise::alerts::incident_links::view::{
    Listed, decode, map_incident, metric_stream_names, other_end, relation_rank, service_of,
    visible,
};

use crate::traces::service_graph::api::viewer_metric_streams;

/// The newest incidents the map lists; the rest are counted.
const OVERLAY_MAX: u64 = 500;
/// Rows read per page while looking for the incidents on the named services.
const NEAR_PAGE: u64 = 500;
/// Most rows read while looking for the incidents on the named services.
const NEAR_MAX_ROWS: u64 = 10_000;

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
    let rows = collect_near(org, near, |after| page_after(org, window, after)).await?;
    Ok(Listed {
        total: rows.len() as u64,
        rows,
    })
}

/// The incidents of a subject's tab: the subject, those on `near`, and the newest active ones;
/// `None` when the subject is not an ops incident of the org.
pub async fn listed_with_subject(
    org: &str,
    window: (i64, i64),
    (subject, near): (&str, Option<&[String]>),
) -> anyhow::Result<Option<Listed>> {
    let found = alert_incident_links::ops_by_ids(org, &[subject.to_string()]).await?;
    let Some(subject) = found.into_iter().next() else {
        return Ok(None);
    };
    let Some(near) = near else {
        let newest = listed_in_window(org, window, None).await?;
        return Ok(Some(merge_listed(subject, newest, Vec::new())));
    };
    let first = page_after(org, window, None).await?;
    let on_near = collect_near(org, near, |after| {
        let first = first.clone();
        async move {
            match after {
                None => Ok(first),
                after => page_after(org, window, after).await,
            }
        }
    })
    .await?;
    let newest = Listed {
        total: first.len() as u64,
        rows: first,
    };
    Ok(Some(merge_listed(subject, newest, on_near)))
}

/// The links of one incident with the incidents on their other end, for a viewer who may read
/// `readable` trace streams and the metric streams their cable hops name.
pub async fn detail_links(
    (org, user_id): (&str, &str),
    incident_id: &str,
    readable: Option<&[String]>,
) -> anyhow::Result<Vec<DetailLink>> {
    let stored = alert_incident_links::of_incident(org, incident_id).await?;
    let views = decode(&stored);
    let metrics = viewer_metric_streams(org, user_id, metric_stream_names(&views)).await;
    // The detail route already requires incident GET.
    let views = visible(views, (readable, metrics.as_deref()), true);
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

async fn page_after(
    org: &str,
    window: (i64, i64),
    after: Option<(i64, String)>,
) -> anyhow::Result<Vec<IncidentSummary>> {
    let cursor = after.as_ref().map(|(onset, id)| (*onset, id.as_str()));
    Ok(alert_incident_links::active_page(org, window, cursor, NEAR_PAGE).await?)
}

fn merge_listed(subject: IncidentSummary, newest: Listed, on_near: Vec<IncidentSummary>) -> Listed {
    let mut seen = HashSet::new();
    let mut rows: Vec<IncidentSummary> = std::iter::once(subject)
        .chain(newest.rows)
        .chain(on_near)
        .filter(|row| seen.insert(row.id.clone()))
        .collect();
    rows.sort_by(|a, b| {
        (std::cmp::Reverse(a.first_alert_at), &a.id)
            .cmp(&(std::cmp::Reverse(b.first_alert_at), &b.id))
    });
    Listed {
        rows,
        total: newest.total,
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

#[cfg(test)]
mod tests {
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
}
