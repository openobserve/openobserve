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
    cmp::Ordering,
    collections::BTreeSet,
    time::{Duration, Instant},
};

use config::meta::resources::{
    MAX_SEARCH_OFFSET, MatchTier, ResourceHit, ResourceKind, ResourceSummary, SearchQuery,
    SearchResponse, SourceReason, SourceResult, SourceStatus,
};
use tokio_util::sync::CancellationToken;

use super::{
    ResourceAccess,
    matching::{IndexedRecord, PreparedQuery},
};

pub(super) const SCAN_BUDGET: Duration = Duration::from_millis(150);
// Scans are CPU-bound, so concurrent ones scale with the cores this node may use.
const SCANS_PER_CPU: usize = 4;
const MAX_SCANS: usize = 64;

pub(super) struct SearchWork {
    query: SearchQuery,
    prepared: PreparedQuery,
    access: Vec<ResourceAccess>,
    rows: Vec<(ResourceKind, Vec<IndexedRecord>)>,
    deadline: Instant,
    cancelled: CancellationToken,
}

impl SearchWork {
    /// `rows` holds each kind `access` enables; the scan budget starts once they are indexed.
    pub fn new(
        query: SearchQuery,
        prepared: PreparedQuery,
        access: Vec<ResourceAccess>,
        rows: Vec<(ResourceKind, Vec<ResourceSummary>)>,
        cancelled: CancellationToken,
    ) -> Self {
        let rows = rows
            .into_iter()
            .take_while(|_| !cancelled.is_cancelled())
            .map(|(kind, rows)| (kind, rows.into_iter().map(IndexedRecord::new).collect()))
            .collect();
        Self {
            query,
            prepared,
            access,
            rows,
            deadline: Instant::now() + SCAN_BUDGET,
            cancelled,
        }
    }

    pub fn execute(mut self) -> SearchResponse {
        let mut loaded = std::mem::take(&mut self.rows);
        let mut response = SearchResponse {
            hits: Vec::new(),
            sources: Vec::new(),
            took_ms: 0,
            rbac_ms: 0,
            catalog_ms: 0,
        };
        for &kind in &self.query.types {
            let Some(access) = self.access.iter().find(|access| access.kind == kind) else {
                response
                    .sources
                    .push(unavailable(kind, SourceReason::PermissionDenied));
                continue;
            };
            if let Some(reason) = access.unavailable_reason {
                response.sources.push(unavailable(kind, reason));
                continue;
            }
            let rows = loaded
                .iter()
                .position(|(held, _)| *held == kind)
                .map(|index| loaded.swap_remove(index).1)
                .unwrap_or_default();
            self.source(&rows, access, &mut response);
        }
        response
    }

    fn source(
        &self,
        rows: &[IndexedRecord],
        access: &ResourceAccess,
        response: &mut SearchResponse,
    ) {
        let keep = self.query.offset + self.query.limit;
        let mut selected = BTreeSet::new();
        // A cancelled search skips loading the remaining kinds, so their empty rows prove nothing.
        let mut complete = !self.cancelled.is_cancelled();
        for (index, row) in rows.iter().enumerate() {
            if index % 64 == 0 && (self.cancelled.is_cancelled() || Instant::now() >= self.deadline)
            {
                complete = false;
                break;
            }
            let tier = if self.prepared.normalized.is_empty() {
                None
            } else {
                let Some(tier) = self.prepared.match_record(row) else {
                    continue;
                };
                Some(tier)
            };
            if !(access.predicate)(&row.summary) {
                continue;
            }
            selected.insert(Candidate { row, tier });
            if selected.len() > keep + 1 {
                selected.pop_last();
            }
        }
        let found_more = selected.len() > keep;
        if found_more {
            selected.pop_last();
        }
        let partial = !complete || access.partial;
        response.sources.push(SourceResult {
            kind: access.kind,
            status: if partial {
                SourceStatus::Partial
            } else {
                SourceStatus::Complete
            },
            has_more: has_more(found_more, complete, keep),
            reason: None,
        });
        response.hits.extend(
            selected
                .into_iter()
                .skip(self.query.offset)
                .map(|candidate| ResourceHit {
                    summary: candidate.row.summary.clone(),
                    match_tier: candidate.tier,
                }),
        );
    }
}

struct Candidate<'a> {
    row: &'a IndexedRecord,
    tier: Option<MatchTier>,
}

impl Ord for Candidate<'_> {
    fn cmp(&self, other: &Self) -> Ordering {
        (
            self.tier,
            self.row.normalized_name.as_str(),
            self.row.summary.kind.as_str(),
            self.row.summary.id.as_str(),
        )
            .cmp(&(
                other.tier,
                other.row.normalized_name.as_str(),
                other.row.summary.kind.as_str(),
                other.row.summary.id.as_str(),
            ))
    }
}

impl PartialOrd for Candidate<'_> {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl PartialEq for Candidate<'_> {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}
impl Eq for Candidate<'_> {}

pub(super) fn unavailable(kind: ResourceKind, reason: SourceReason) -> SourceResult {
    SourceResult {
        kind,
        status: SourceStatus::Unavailable,
        has_more: None,
        reason: Some(reason),
    }
}

pub(super) fn scan_permits(cpu_num: usize) -> usize {
    (cpu_num * SCANS_PER_CPU).clamp(1, MAX_SCANS)
}

/// A scan cut short only knows of more rows it found, and no page starts past the offset cap.
fn has_more(found_more: bool, complete: bool, next_offset: usize) -> Option<bool> {
    match (found_more, complete) {
        (true, _) => Some(next_offset <= MAX_SEARCH_OFFSET),
        (false, true) => Some(false),
        (false, false) => None,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use config::meta::resources::ResourceRoute;

    use super::*;

    fn row(id: &str, name: &str) -> ResourceSummary {
        ResourceSummary {
            kind: ResourceKind::Function,
            id: id.into(),
            name: name.into(),
            folder_id: None,
            folder_name: None,
            route_ref: ResourceRoute::Function {
                function_name: id.into(),
            },
            enabled: None,
            email: None,
            is_siem: false,
        }
    }

    fn allow(kind: ResourceKind) -> ResourceAccess {
        ResourceAccess {
            kind,
            predicate: Arc::new(|_| true),
            partial: false,
            unavailable_reason: None,
        }
    }

    fn work(rows: Vec<ResourceSummary>, q: &str, limit: usize, offset: usize) -> SearchWork {
        let kind = ResourceKind::Function;
        SearchWork::new(
            SearchQuery {
                q: q.into(),
                types: vec![kind],
                limit,
                offset,
            },
            PreparedQuery::new(q).unwrap(),
            vec![allow(kind)],
            vec![(kind, rows)],
            CancellationToken::new(),
        )
    }

    fn hit_ids(response: &SearchResponse) -> Vec<&str> {
        response
            .hits
            .iter()
            .map(|hit| hit.summary.id.as_str())
            .collect()
    }

    #[test]
    fn scan_filters_before_top_k_and_pages_by_offset() {
        let rows = vec![row("hidden", "Pay"), row("b", "Pay b"), row("c", "Pay c")];
        let page = |offset| {
            let mut work = work(rows.clone(), "pay", 1, offset);
            work.access[0].predicate = Arc::new(|row| row.id != "hidden");
            work.execute()
        };
        let first = page(0);
        assert_eq!(hit_ids(&first), ["b"]);
        assert_eq!(first.sources[0].has_more, Some(true));
        let second = page(1);
        assert_eq!(hit_ids(&second), ["c"]);
        assert_eq!(second.sources[0].has_more, Some(false));
        assert!(page(2).hits.is_empty());
    }

    #[test]
    fn pages_do_not_depend_on_the_order_the_source_returns_rows_in() {
        let rows = vec![
            row("b", "Pay"),
            row("a", "Pay"),
            row("z", "Payment"),
            row("m", "pay"),
            row("x", "Repay"),
        ];
        let pages = |rows: Vec<ResourceSummary>| {
            (0..rows.len())
                .flat_map(|offset| {
                    hit_ids(&work(rows.clone(), "pay", 1, offset).execute())
                        .into_iter()
                        .map(String::from)
                        .collect::<Vec<_>>()
                })
                .collect::<Vec<_>>()
        };
        let mut reversed = rows.clone();
        reversed.reverse();
        assert_eq!(pages(rows), ["a", "b", "m", "z", "x"]);
        assert_eq!(pages(reversed), ["a", "b", "m", "z", "x"]);
    }

    #[test]
    fn capped_or_cancelled_scans_never_claim_complete() {
        let rows = vec![row("f1", "Old"), row("f2", "Older")];
        let mut capped = work(rows.clone(), "Old", 1, 0);
        capped.access[0].partial = true;
        let source = &capped.execute().sources[0];
        assert_eq!(source.status, SourceStatus::Partial);
        assert_eq!(source.has_more, Some(true));
        let cancelled = work(rows, "none", 20, 0);
        cancelled.cancelled.cancel();
        let source = &cancelled.execute().sources[0];
        assert_eq!(source.status, SourceStatus::Partial);
        assert_eq!(source.has_more, None);
        let skipped = work(Vec::new(), "none", 20, 0);
        skipped.cancelled.cancel();
        assert_eq!(skipped.execute().sources[0].status, SourceStatus::Partial);
    }

    #[test]
    fn unavailable_kinds_report_their_reason_beside_the_searched_ones() {
        let mut work = work(vec![row("f1", "Pay")], "pay", 20, 0);
        work.query.types = vec![
            ResourceKind::Dashboard,
            ResourceKind::Function,
            ResourceKind::User,
        ];
        work.access.push(ResourceAccess {
            unavailable_reason: Some(SourceReason::PermissionUnavailable),
            ..allow(ResourceKind::Dashboard)
        });
        let response = work.execute();
        let sources = response
            .sources
            .iter()
            .map(|source| (source.kind, source.status, source.reason))
            .collect::<Vec<_>>();
        assert_eq!(
            sources,
            [
                (
                    ResourceKind::Dashboard,
                    SourceStatus::Unavailable,
                    Some(SourceReason::PermissionUnavailable)
                ),
                (ResourceKind::Function, SourceStatus::Complete, None),
                (
                    ResourceKind::User,
                    SourceStatus::Unavailable,
                    Some(SourceReason::PermissionDenied)
                ),
            ]
        );
        assert_eq!(hit_ids(&response), ["f1"]);
    }

    #[test]
    fn scan_permits_scale_with_cpus_up_to_the_cap() {
        assert_eq!(scan_permits(2), 8);
        assert_eq!(scan_permits(16), 64);
        assert_eq!(scan_permits(32), MAX_SCANS);
        assert_eq!(scan_permits(0), 1);
    }

    #[test]
    fn has_more_is_unknown_for_a_cut_scan_and_stops_at_the_offset_cap() {
        assert_eq!(has_more(true, true, 40), Some(true));
        assert_eq!(has_more(true, false, 40), Some(true));
        assert_eq!(has_more(false, true, 40), Some(false));
        assert_eq!(has_more(false, false, 40), None);
        assert_eq!(has_more(true, true, MAX_SEARCH_OFFSET), Some(true));
        assert_eq!(has_more(true, true, MAX_SEARCH_OFFSET + 1), Some(false));
    }
}
