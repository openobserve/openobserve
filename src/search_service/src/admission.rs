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
    QueryTracker,
    datafusion::request::PartitionRequest,
    work_group::{DeferredLock, acquire_work_group_lock},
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

/// A cluster leader search admitted to run: it holds its queue place and node slots and counts
/// as running until dropped.
pub struct Admission {
    /// Milliseconds the search waited in the queue and for node slots.
    pub waited: usize,
    /// The work group the search runs in; only enterprise picks one.
    pub work_group: Option<String>,
    _lock: DeferredLock,
    _gauge: QueryGauge,
    #[cfg(feature = "enterprise")]
    _node_slots: Option<NodeSlotGuard>,
}

impl Admission {
    /// Waits in the work group queue, then for node slots, until `deadline`, and adds the work
    /// group to `req`.
    pub async fn acquire(
        query_tracker: &QueryTracker,
        req: &mut PartitionRequest,
        deadline: Instant,
        nodes: &[Node],
        files: &[&FileId],
    ) -> Result<Self> {
        let trace_id = query_tracker.trace_id();
        let mut gauge = QueryGauge::pending(&req.org_id);
        let lock =
            acquire_work_group_lock(query_tracker, req, deadline, "logs", nodes, files).await?;
        req.add_work_group(Some(lock.work_group_str.clone()));

        #[cfg(feature = "enterprise")]
        let work_group = lock.work_group.clone().unwrap_or(WorkGroup::Short);
        #[cfg(feature = "enterprise")]
        let (node_slots, slot_wait) =
            reserve_node_slots(trace_id, nodes, &work_group, deadline).await?;
        #[cfg(not(feature = "enterprise"))]
        let slot_wait = 0;
        let waited = lock.took_wait + slot_wait;
        log::info!("[trace_id {trace_id}] flight->search: total wait in queue took: {waited} ms");

        gauge.mark_running();
        Ok(Self {
            waited,
            #[cfg(feature = "enterprise")]
            work_group: Some(work_group.to_string()),
            #[cfg(not(feature = "enterprise"))]
            work_group: None,
            _lock: lock,
            _gauge: gauge,
            #[cfg(feature = "enterprise")]
            _node_slots: node_slots,
        })
    }
}

/// Reserves the search's slots on its nodes when slot admission is on; returns the wait in ms.
#[cfg(feature = "enterprise")]
async fn reserve_node_slots(
    trace_id: &str,
    nodes: &[Node],
    work_group: &WorkGroup,
    deadline: Instant,
) -> Result<(Option<NodeSlotGuard>, usize)> {
    if get_o2_config().work_group.max_nodes_per_query == 0 {
        return Ok((None, 0));
    }

    let start = Instant::now();
    let remaining_ms = deadline.saturating_duration_since(start).as_millis() as u64;
    let guard = acquire_node_slots(trace_id, nodes, work_group, remaining_ms).await?;
    let took = start.elapsed().as_millis() as usize;
    log::info!("[trace_id {trace_id}] flight->search: wait in node slot queue took: {took} ms");
    Ok((Some(guard), took))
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
