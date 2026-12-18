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

use config::{get_config, meta::cluster::Node, metrics};
use infra::{
    dist_lock,
    errors::{Error, Result},
    file_list::FileId,
};
#[cfg(feature = "enterprise")]
use {
    crate::QueryPhase,
    config::meta::search::SearchEventType,
    infra::{errors::ErrorCodes, runtime::DATAFUSION_RUNTIME},
    o2_enterprise::enterprise::{
        common::config::get_config as get_o2_config,
        search::{
            WorkGroup,
            admission::{NodeSlotGuard, acquire_node_slots},
            work_group::ConcurrencyStatus,
        },
    },
    tokio::sync::oneshot,
};

use super::{QueryTracker, utils::AsyncDefer};
use crate::datafusion::request::PartitionRequest;

/// Guard that automatically releases work group lock when dropped
pub struct DeferredLock {
    pub took_wait: usize,
    #[cfg(feature = "enterprise")]
    pub work_group: Option<WorkGroup>,
    pub work_group_str: String,
    _guard: AsyncDefer,
}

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
        let mut gauge = Self::pending(org_id);
        gauge.mark_running();
        gauge
    }

    pub fn mark_running(&mut self) {
        if self.running {
            return;
        }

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

/// The shared state one admission touches: the NATS admission lock and the search queue.
#[cfg(feature = "enterprise")]
struct QueueAdmission<'a> {
    trace_id: &'a str,
    locker_key: &'a str,
    work_group: &'a WorkGroup,
    org_id: &'a str,
    user_id: Option<&'a str>,
    search_type: Option<SearchEventType>,
}

#[cfg(feature = "enterprise")]
impl QueueAdmission<'_> {
    /// Whether the search waits holding the admission lock, so it admits in arrival order.
    fn in_order(&self) -> bool {
        self.search_type != Some(SearchEventType::PublicDashboard)
    }

    async fn lock(&self, secs: u64) -> Result<HeldLock> {
        let cfg = get_config();
        let lock = if cfg.common.local_mode || !cfg.common.feature_query_queue_enabled {
            None
        } else {
            dist_lock::lock_with_trace_id(self.trace_id, self.locker_key, secs)
                .await
                .map_err(|e| Error::Message(e.to_string()))?
        };
        Ok(HeldLock {
            trace_id: self.trace_id.to_string(),
            lock,
        })
    }

    async fn need_wait(&self) -> Result<(bool, ConcurrencyStatus)> {
        self.work_group
            .need_wait(Some(self.org_id), self.user_id, self.search_type)
            .await
            .map_err(|e| Error::Message(e.to_string()))
    }

    async fn process(&self) -> Result<()> {
        self.work_group
            .process(
                self.trace_id,
                Some(self.org_id),
                self.user_id,
                self.search_type,
            )
            .await
            .map_err(|e| Error::Message(e.to_string()))
    }

    /// Deletes this search's queue row; owned so a drop guard can run it.
    fn release(&self) -> impl Future<Output = Result<()>> + Send + 'static {
        let (work_group, trace_id) = (self.work_group.clone(), self.trace_id.to_string());
        let (org_id, user_id) = (self.org_id.to_string(), self.user_id.map(str::to_string));
        async move {
            work_group
                .done(&trace_id, Some(&org_id), user_id.as_deref())
                .await
                .map_err(|e| Error::Message(e.to_string()))
        }
    }
}

/// The admission lock; a caller dropped while holding it would skip `unlock`, so `Drop` unlocks.
#[cfg(feature = "enterprise")]
struct HeldLock {
    trace_id: String,
    lock: Option<dist_lock::Locker>,
}

#[cfg(feature = "enterprise")]
impl HeldLock {
    /// Unlocks in a task of its own, which finishes even when the caller is dropped meanwhile.
    async fn unlock(mut self) -> Result<()> {
        let lock = self.lock.take();
        let trace_id = std::mem::take(&mut self.trace_id);
        let task = DATAFUSION_RUNTIME
            .spawn(async move { dist_lock::unlock_with_trace_id(&trace_id, &lock).await });
        task.await.map_err(|e| Error::Message(e.to_string()))?
    }
}

#[cfg(feature = "enterprise")]
impl Drop for HeldLock {
    fn drop(&mut self) {
        let Some(lock) = self.lock.take() else {
            return;
        };
        let trace_id = std::mem::take(&mut self.trace_id);
        DATAFUSION_RUNTIME.spawn(async move {
            if let Err(e) = dist_lock::unlock_with_trace_id(&trace_id, &Some(lock)).await {
                log::error!(
                    "[trace_id {trace_id}] search: failed to unlock a dropped admission: {e}"
                );
            }
        });
    }
}

/// OSS version: Uses distributed lock for concurrency control
#[cfg(not(feature = "enterprise"))]
#[tracing::instrument(
    name = "service:search:work_group:check",
    skip_all,
    fields(caller = caller)
)]
pub async fn check_work_group(
    query_tracker: &QueryTracker,
    deadline: Instant,
    caller: &str,
) -> Result<DeferredLock> {
    let trace_id = query_tracker.trace_id();
    let start = Instant::now();
    let cfg = get_config();
    let work_group_str = "global".to_string();

    let locker_key = format!("/search/cluster_queue/{work_group_str}");
    let locker = if cfg.common.local_mode || !cfg.common.feature_query_queue_enabled {
        None
    } else {
        let secs = secs_left(deadline).unwrap_or(1);
        dist_lock::lock_with_trace_id(trace_id, &locker_key, secs)
            .await
            .map_err(|e| Error::Message(e.to_string()))?
    };

    let took_wait = start.elapsed().as_millis() as usize;
    log::info!("[trace_id {trace_id}] {caller}->search: wait in queue took: {took_wait} ms");

    // Create cleanup guard
    let trace_id_owned = trace_id.to_string();
    let caller_owned = caller.to_string();
    let guard = AsyncDefer::new(async move {
        if let Err(e) = dist_lock::unlock_with_trace_id(&trace_id_owned, &locker).await {
            log::error!(
                "[trace_id {trace_id_owned}] {caller_owned}->search: failed to unlock: {e:?}"
            );
        }
    });

    Ok(DeferredLock {
        took_wait,
        work_group_str,
        _guard: guard,
    })
}

/// Enterprise version: Uses workgroup concurrency control with waiting
#[cfg(feature = "enterprise")]
#[tracing::instrument(
    name = "service:search:work_group:check",
    skip_all,
    fields(caller = caller, work_group = ?work_group)
)]
pub async fn check_work_group(
    query_tracker: &QueryTracker,
    org_id: &str,
    user_id: Option<&str>,
    search_type: Option<SearchEventType>,
    deadline: Instant,
    work_group: WorkGroup,
    caller: &str,
) -> Result<DeferredLock> {
    let trace_id = query_tracker.trace_id();
    let start = Instant::now();
    let work_group_str = work_group.to_string();
    let locker_key = format!("/search/cluster_queue/{work_group_str}");

    // Check all three concurrency levels (global, org, user) and add to the workgroup queue
    let slot = work_group_checking(
        query_tracker,
        deadline,
        org_id,
        &locker_key,
        &work_group,
        user_id,
        search_type,
        caller,
    )
    .await?;

    let took_wait = start.elapsed().as_millis() as usize;
    log::info!("[trace_id {trace_id}] {caller}->search: wait in queue took: {took_wait} ms");

    // Dropping the slot deletes this search's queue row.
    let guard = AsyncDefer::new(async move { drop(slot) });

    Ok(DeferredLock {
        took_wait,
        work_group: Some(work_group),
        work_group_str,
        _guard: guard,
    })
}

/// Waits for a slot and admits the search: in arrival order under the admission lock, or for a
/// public build by polling outside it so a full per-type cap does not block the group.
#[cfg(feature = "enterprise")]
#[allow(clippy::too_many_arguments)]
#[tracing::instrument(name = "service:search:work_group:checking", skip_all, fields(user_id = user_id))]
pub async fn work_group_checking(
    query_tracker: &QueryTracker,
    deadline: Instant,
    org_id: &str,
    locker_key: &str,
    work_group: &WorkGroup,
    user_id: Option<&str>,
    search_type: Option<SearchEventType>,
    caller: &str,
) -> Result<AsyncDefer> {
    let trace_id = query_tracker.trace_id();
    let abort_receiver = match query_tracker.abort_receiver(QueryPhase::Queued) {
        Ok(receiver) => receiver,
        Err(err) => {
            log::warn!(
                "[trace_id {trace_id}] search->cluster: request canceled, missing work-group registration: {err}"
            );
            return Err(Error::ErrorCode(ErrorCodes::SearchCancelQuery(format!(
                "[trace_id {trace_id}] search->cluster: request canceled, missing work-group registration: {err}"
            ))));
        }
    };
    let admission = QueueAdmission {
        trace_id,
        locker_key,
        work_group,
        org_id,
        user_id,
        search_type,
    };
    // Boxed: the nested admission future otherwise overflows the layout depth of its callers.
    Box::pin(admit(
        &admission,
        trace_id,
        org_id,
        deadline,
        abort_receiver,
        caller,
    ))
    .await
}

/// Acquire work group lock with automatic work group prediction (enterprise)
/// or simple distributed lock (OSS)
///
/// This is a high-level helper that encapsulates:
/// - Determining if request is a background task
/// - Predicting appropriate work group
/// - Adding work group to search server
/// - Acquiring the work group lock
#[cfg(not(feature = "enterprise"))]
pub async fn acquire_work_group_lock(
    query_tracker: &QueryTracker,
    _req: &PartitionRequest,
    deadline: Instant,
    caller: &str,
    _nodes: &[Node],
    _file_id_list_vec: &[&FileId],
) -> Result<DeferredLock> {
    check_work_group(query_tracker, deadline, caller).await
}

#[cfg(feature = "enterprise")]
pub async fn acquire_work_group_lock(
    query_tracker: &QueryTracker,
    req: &PartitionRequest,
    deadline: Instant,
    caller: &str,
    nodes: &[Node],
    file_id_list_vec: &[&FileId],
) -> Result<DeferredLock> {
    let search_type = req
        .search_event_type
        .as_ref()
        .and_then(|st| st.parse::<SearchEventType>().ok());
    let is_background_task = search_type.is_some_and(|st| st.is_background());

    let work_group = o2_enterprise::enterprise::search::work_group::predict(
        nodes,
        file_id_list_vec,
        is_background_task,
    );

    query_tracker.set_work_group(work_group.clone());

    let user_id = req.user_id.as_deref();

    check_work_group(
        query_tracker,
        &req.org_id,
        user_id,
        search_type,
        deadline,
        work_group,
        caller,
    )
    .await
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

/// Admits the search and returns its slot, which deletes the queue row when dropped.
#[cfg(feature = "enterprise")]
async fn admit(
    adm: &QueueAdmission<'_>,
    trace_id: &str,
    org_id: &str,
    deadline: Instant,
    mut abort: oneshot::Receiver<()>,
    caller: &str,
) -> Result<AsyncDefer> {
    let slot = if adm.in_order() {
        admit_in_order(adm, trace_id, org_id, deadline, &mut abort, caller).await?
    } else {
        admit_polling(adm, trace_id, org_id, deadline, &mut abort, caller).await?
    };
    // A cancel during the attempt would otherwise run the search; returning drops `slot`.
    if !matches!(abort.try_recv(), Err(oneshot::error::TryRecvError::Empty)) {
        return Err(canceled_in_queue(trace_id));
    }
    Ok(slot)
}

/// Holds the admission lock across the wait, as on main, so searches queued on it admit in order.
#[cfg(feature = "enterprise")]
async fn admit_in_order(
    adm: &QueueAdmission<'_>,
    trace_id: &str,
    org_id: &str,
    deadline: Instant,
    abort: &mut oneshot::Receiver<()>,
    caller: &str,
) -> Result<AsyncDefer> {
    let Some(lock_secs) = secs_left(deadline) else {
        return Err(queue_timeout(trace_id, org_id, caller));
    };
    let lock = match adm.lock(lock_secs).await {
        Ok(lock) => lock,
        Err(_) if Instant::now() >= deadline => {
            return Err(queue_timeout(trace_id, org_id, caller));
        }
        Err(e) => return Err(e),
    };
    let mut waited = false;
    let admitted = loop {
        if Instant::now() >= deadline {
            break Err(queue_timeout(trace_id, org_id, caller));
        }
        match adm.need_wait().await {
            Ok((false, status)) => {
                if waited {
                    log::info!(
                        "[trace_id {trace_id}] {caller}: approved in work_group: {status:?}"
                    );
                }
                break insert(adm, trace_id, caller).await;
            }
            Ok((true, status)) if !waited => {
                log::info!("[trace_id {trace_id}] {caller}: waiting in work_group: {status:?}");
                waited = true;
            }
            Ok((true, _)) => {}
            Err(e) => break Err(e),
        }
        tokio::select! {
            _ = tokio::time::sleep(std::time::Duration::from_millis(100)) => {}
            _ = &mut *abort => break Err(canceled_in_queue(trace_id)),
        }
    };
    match lock.unlock().await {
        Ok(()) => admitted,
        // Dropping the admitted slot frees it.
        Err(e) if admitted.is_ok() => Err(e),
        Err(e) => {
            log::warn!("[trace_id {trace_id}] search: unlock failed after a refused attempt: {e}");
            admitted
        }
    }
}

/// Polls the caps without the lock until a slot looks free, then admits through `try_admit`.
#[cfg(feature = "enterprise")]
async fn admit_polling(
    adm: &QueueAdmission<'_>,
    trace_id: &str,
    org_id: &str,
    deadline: Instant,
    abort: &mut oneshot::Receiver<()>,
    caller: &str,
) -> Result<AsyncDefer> {
    let mut waited = false;
    loop {
        let Some(lock_secs) = secs_left(deadline) else {
            return Err(queue_timeout(trace_id, org_id, caller));
        };
        let (wait, status) = adm.need_wait().await?;
        if !wait {
            if let Some(slot) =
                try_admit(adm, lock_secs, trace_id, org_id, deadline, caller).await?
            {
                if waited {
                    log::info!(
                        "[trace_id {trace_id}] {caller}: approved in work_group: {status:?}"
                    );
                }
                return Ok(slot);
            }
        } else if !waited {
            log::info!("[trace_id {trace_id}] {caller}: waiting in work_group: {status:?}");
            waited = true;
        }
        tokio::select! {
            _ = tokio::time::sleep(std::time::Duration::from_millis(100)) => {}
            _ = &mut *abort => return Err(canceled_in_queue(trace_id)),
        }
    }
}

/// Takes the admission lock, rechecks every cap, inserts when still free and releases the lock.
#[cfg(feature = "enterprise")]
async fn try_admit(
    adm: &QueueAdmission<'_>,
    lock_secs: u64,
    trace_id: &str,
    org_id: &str,
    deadline: Instant,
    caller: &str,
) -> Result<Option<AsyncDefer>> {
    let lock = match adm.lock(lock_secs).await {
        Ok(lock) => lock,
        Err(_) if Instant::now() >= deadline => {
            return Err(queue_timeout(trace_id, org_id, caller));
        }
        Err(e) => return Err(e),
    };
    let admitted = match adm.need_wait().await {
        Ok((false, _)) => insert(adm, trace_id, caller).await.map(Some),
        Ok((true, _)) => Ok(None),
        Err(e) => Err(e),
    };
    match lock.unlock().await {
        Ok(()) => admitted,
        // Dropping the admitted slot frees it.
        Err(e) if matches!(admitted, Ok(Some(_))) => Err(e),
        Err(e) => {
            log::warn!("[trace_id {trace_id}] search: unlock failed after a refused attempt: {e}");
            admitted
        }
    }
}

/// Inserts the queue row with its release guard armed first, so a search dropped after the insert
/// still frees its slot.
#[cfg(feature = "enterprise")]
async fn insert(adm: &QueueAdmission<'_>, trace_id: &str, caller: &str) -> Result<AsyncDefer> {
    let (release, trace_id, caller) = (adm.release(), trace_id.to_string(), caller.to_string());
    let slot = AsyncDefer::new(async move {
        if let Err(e) = release.await {
            log::error!(
                "[trace_id {trace_id}] {caller}->search: failed to release the work group slot: {e:?}"
            );
        }
    });
    adm.process().await?;
    Ok(slot)
}

/// Whole seconds left before `deadline`, rounded up; `None` once it has passed.
fn secs_left(deadline: Instant) -> Option<u64> {
    let left = deadline.checked_duration_since(Instant::now())?;
    (!left.is_zero()).then(|| (left.as_millis().max(1) as u64).div_ceil(1000))
}

#[cfg(feature = "enterprise")]
fn queue_timeout(trace_id: &str, org_id: &str, caller: &str) -> Error {
    metrics::QUERY_TIMEOUT_NUMS
        .with_label_values(&[org_id])
        .inc();
    Error::Message(format!(
        "[trace_id {trace_id}] {caller}->search: request timeout in queue"
    ))
}

#[cfg(feature = "enterprise")]
fn canceled_in_queue(trace_id: &str) -> Error {
    log::warn!("[trace_id {trace_id}] search->cluster: waiting in queue was canceled");
    Error::ErrorCode(ErrorCodes::SearchCancelQuery(format!(
        "[trace_id {trace_id}] search->cluster: waiting in queue was canceled"
    )))
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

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
    fn a_gauge_dropped_while_pending_uncounts_it() {
        let org = "gauge_pending_org";
        let gauge = QueryGauge::pending(org);
        assert_eq!(counted(org), (1, 0));

        drop(gauge);
        assert_eq!(counted(org), (0, 0));
    }

    #[test]
    fn a_gauge_moves_to_running_once_and_drops_to_zero() {
        let org = "gauge_running_org";
        let mut gauge = QueryGauge::pending(org);
        gauge.mark_running();
        gauge.mark_running();
        assert_eq!(counted(org), (0, 1));

        drop(gauge);
        assert_eq!(counted(org), (0, 0));

        drop(QueryGauge::running(org));
        assert_eq!(counted(org), (0, 0));
    }

    #[test]
    fn secs_left_rounds_up_and_ends_at_the_deadline() {
        let now = Instant::now();
        assert_eq!(secs_left(now + Duration::from_millis(1500)), Some(2));
        assert_eq!(secs_left(now + Duration::from_secs(30)), Some(30));
        assert_eq!(secs_left(now), None);
        assert_eq!(secs_left(now - Duration::from_secs(1)), None);
    }
}
