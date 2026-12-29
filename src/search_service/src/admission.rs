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

use std::time::Instant;

use config::{meta::cluster::Node, metrics};
use infra::{errors::Result, file_list::FileId};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::{
    common::config::get_config as get_o2_config,
    search::{
        WorkGroup,
        admission::{NodeSlotGuard, acquire_node_slots},
    },
};

use crate::{
    QueryTracker, datafusion::request::PartitionRequest, utils::AsyncDefer,
    work_group::QueuedSearch,
};

/// Counts a leader search as pending, then running once admitted; dropping it uncounts it.
pub struct QueryGauge {
    org_id: String,
    running: bool,
}

impl QueryGauge {
    pub fn pending(org_id: &str) -> Self {
        metrics::QUERY_PENDING_NUMS
            .with_label_values(&[org_id])
            .inc();
        Self {
            org_id: org_id.to_string(),
            running: false,
        }
    }

    pub fn running(org_id: &str) -> Self {
        metrics::QUERY_RUNNING_NUMS
            .with_label_values(&[org_id])
            .inc();
        Self {
            org_id: org_id.to_string(),
            running: true,
        }
    }

    pub fn mark_running(&mut self) {
        self.running = true;
        metrics::QUERY_PENDING_NUMS
            .with_label_values(&[&self.org_id])
            .dec();
        metrics::QUERY_RUNNING_NUMS
            .with_label_values(&[&self.org_id])
            .inc();
    }
}

impl Drop for QueryGauge {
    fn drop(&mut self) {
        let gauge = if self.running {
            &metrics::QUERY_RUNNING_NUMS
        } else {
            &metrics::QUERY_PENDING_NUMS
        };
        gauge.with_label_values(&[&self.org_id]).dec();
    }
}

/// A search admitted to run: it holds its queue place and node slots until dropped.
pub struct Admission {
    /// Milliseconds the search waited in the queue and for node slots.
    pub waited: usize,
    /// The work group the search runs in.
    pub work_group: String,
    _place: AsyncDefer,
    _gauge: Option<QueryGauge>,
    #[cfg(feature = "enterprise")]
    _node_slots: Option<NodeSlotGuard>,
}

impl Admission {
    /// Admits a cluster leader's search, which counts as pending and then running, and adds the
    /// work group to `req`.
    pub async fn leader(
        query_tracker: &QueryTracker,
        req: &mut PartitionRequest,
        deadline: Instant,
        nodes: &[Node],
        files: &[&FileId],
    ) -> Result<Self> {
        let mut gauge = QueryGauge::pending(&req.org_id);
        let search = queued_search(query_tracker, req, deadline, "logs");
        let mut admission = Self::acquire(search, nodes, Some(files), true).await?;
        req.add_work_group(Some(admission.work_group.clone()));

        gauge.mark_running();
        admission._gauge = Some(gauge);
        Ok(admission)
    }

    /// Admits a super cluster follower's search, which takes no node slots, and adds the work
    /// group to `req`.
    pub async fn follower(
        query_tracker: &QueryTracker,
        req: &mut PartitionRequest,
        deadline: Instant,
        nodes: &[Node],
        files: &[&FileId],
    ) -> Result<Self> {
        let search = queued_search(query_tracker, req, deadline, "super_cluster_follower");
        let admission = Self::acquire(search, nodes, Some(files), false).await?;
        req.add_work_group(Some(admission.work_group.clone()));
        Ok(admission)
    }

    pub async fn promql(search: QueuedSearch<'_>, nodes: &[Node]) -> Result<Self> {
        Self::acquire(search, nodes, None, true).await
    }

    async fn acquire(
        search: QueuedSearch<'_>,
        nodes: &[Node],
        files: Option<&[&FileId]>,
        _takes_node_slots: bool,
    ) -> Result<Self> {
        let (trace_id, caller) = (search.query_tracker.trace_id(), search.caller);
        let start = Instant::now();

        let work_group = search.pick_work_group(nodes, files);
        let place = search.enter_queue(&work_group).await?;
        log::info!(
            "[trace_id {trace_id}] {caller}->search: wait in queue took: {} ms",
            start.elapsed().as_millis()
        );

        #[cfg(feature = "enterprise")]
        let node_slots = if _takes_node_slots {
            reserve_node_slots(&search, nodes, &work_group).await?
        } else {
            None
        };

        let waited = start.elapsed().as_millis() as usize;
        log::info!(
            "[trace_id {trace_id}] {caller}->search: total wait in queue took: {waited} ms, work_group: {work_group}"
        );

        Ok(Self {
            waited,
            work_group: work_group.to_string(),
            _place: place,
            _gauge: None,
            #[cfg(feature = "enterprise")]
            _node_slots: node_slots,
        })
    }
}

fn queued_search<'a>(
    query_tracker: &'a QueryTracker,
    req: &'a PartitionRequest,
    deadline: Instant,
    caller: &'a str,
) -> QueuedSearch<'a> {
    QueuedSearch {
        query_tracker,
        org_id: &req.org_id,
        user_id: req.user_id.as_deref(),
        search_type: req.search_event_type.as_ref().and_then(|t| t.parse().ok()),
        deadline,
        caller,
    }
}

/// Reserves the search's slots on its nodes when slot admission is on.
#[cfg(feature = "enterprise")]
async fn reserve_node_slots(
    search: &QueuedSearch<'_>,
    nodes: &[Node],
    work_group: &WorkGroup,
) -> Result<Option<NodeSlotGuard>> {
    if get_o2_config().work_group.max_nodes_per_query == 0 {
        return Ok(None);
    }

    let (trace_id, caller) = (search.query_tracker.trace_id(), search.caller);
    let start = Instant::now();
    let remaining_ms = search.deadline.saturating_duration_since(start).as_millis() as u64;
    let guard = acquire_node_slots(trace_id, nodes, work_group, remaining_ms).await?;
    log::info!(
        "[trace_id {trace_id}] {caller}->search: wait in node slot queue took: {} ms",
        start.elapsed().as_millis()
    );
    Ok(Some(guard))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// (pending, running) for `org_id`; each test uses its own org, as the gauges are global.
    fn counted(org_id: &str) -> (i64, i64) {
        (
            metrics::QUERY_PENDING_NUMS
                .with_label_values(&[org_id])
                .get(),
            metrics::QUERY_RUNNING_NUMS
                .with_label_values(&[org_id])
                .get(),
        )
    }

    #[test]
    fn a_gauge_moves_to_running_and_drops_to_zero() {
        let org = "gauge_running_org";
        drop(QueryGauge::pending(org));
        assert_eq!(counted(org), (0, 0));

        let mut gauge = QueryGauge::pending(org);
        assert_eq!(counted(org), (1, 0));
        gauge.mark_running();
        assert_eq!(counted(org), (0, 1));

        drop(gauge);
        assert_eq!(counted(org), (0, 0));

        drop(QueryGauge::running(org));
        assert_eq!(counted(org), (0, 0));
    }
}
