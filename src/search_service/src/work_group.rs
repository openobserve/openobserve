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

use config::{
    get_config,
    meta::{cluster::Node, search::SearchEventType},
    metrics,
};
use infra::{
    dist_lock,
    errors::{Error, ErrorCodes, Result},
    file_list::FileId,
};
#[cfg(feature = "enterprise")]
use {
    crate::QueryPhase,
    o2_enterprise::enterprise::search::{
        WorkGroup,
        work_group::{ConcurrencyStatus, predict},
    },
    std::time::Duration,
    tokio::sync::oneshot,
};

use super::{QueryTracker, utils::AsyncDefer};

/// A search that asks for a place in its work group's queue.
pub struct QueuedSearch<'a> {
    pub query_tracker: &'a QueryTracker,
    pub org_id: &'a str,
    pub user_id: Option<&'a str>,
    pub search_type: Option<SearchEventType>,
    pub deadline: Instant,
    /// Names the search in logs and errors.
    pub caller: &'a str,
}

impl QueuedSearch<'_> {
    /// OSS runs every search in one group.
    #[cfg(not(feature = "enterprise"))]
    pub fn pick_work_group(&self, _nodes: &[Node], _files: Option<&[&FileId]>) -> String {
        "global".to_string()
    }

    /// Predicts the group from the files to scan; a search without a file list (PromQL) is short.
    #[cfg(feature = "enterprise")]
    pub fn pick_work_group(&self, nodes: &[Node], files: Option<&[&FileId]>) -> WorkGroup {
        let Some(files) = files else {
            return WorkGroup::Short;
        };

        let is_background = self.search_type.is_some_and(|st| st.is_background());
        let work_group = predict(nodes, files, is_background);
        self.query_tracker.set_work_group(work_group.clone());
        work_group
    }

    /// Waits for the queue lock, which the search holds until the returned place is dropped.
    #[cfg(not(feature = "enterprise"))]
    #[tracing::instrument(
        name = "service:search:work_group:check",
        skip_all,
        fields(caller = self.caller)
    )]
    pub async fn enter_queue(&self, work_group: &str) -> Result<AsyncDefer> {
        let lock = self.lock(work_group).await?;

        let trace_id = self.query_tracker.trace_id().to_string();
        let caller = self.caller.to_string();
        Ok(AsyncDefer::new(async move {
            if let Err(e) = dist_lock::unlock_with_trace_id(&trace_id, &lock).await {
                log::error!("[trace_id {trace_id}] {caller}->search: failed to unlock: {e:?}");
            }
        }))
    }

    /// Waits until the global, org and user limits of the group have room, then adds the search's
    /// queue row, which goes away when the returned place is dropped.
    #[cfg(feature = "enterprise")]
    #[tracing::instrument(
        name = "service:search:work_group:check",
        skip_all,
        fields(caller = self.caller, user_id = self.user_id, work_group = ?work_group)
    )]
    pub async fn enter_queue(&self, work_group: &WorkGroup) -> Result<AsyncDefer> {
        let abort = self
            .query_tracker
            .abort_receiver(QueryPhase::Queued)
            .map_err(|e| {
                self.canceled(&format!(
                    "request canceled, missing work-group registration: {e}"
                ))
            })?;

        // Boxed: the nested admission future otherwise overflows the layout depth of its callers.
        Box::pin(self.admit(work_group, abort)).await
    }

    #[cfg(feature = "enterprise")]
    async fn admit(
        &self,
        work_group: &WorkGroup,
        mut abort: oneshot::Receiver<()>,
    ) -> Result<AsyncDefer> {
        // A public build waits outside the lock, so its full per-type cap does not block the group.
        let in_order = self.search_type != Some(SearchEventType::PublicDashboard);

        let place = loop {
            if !in_order {
                self.wait_for_room(work_group, &mut abort).await?;
            }
            if let Some(place) = self.admit_locked(work_group, in_order, &mut abort).await? {
                break place;
            }
        };

        // A cancel during the attempt would otherwise run the search; returning drops `place`.
        self.check_canceled(&mut abort)?;
        Ok(place)
    }

    /// Admits under the queue lock. In order, it waits for room holding the lock, so searches
    /// queued on it keep their order; otherwise a group that filled up again gives `None`.
    #[cfg(feature = "enterprise")]
    async fn admit_locked(
        &self,
        work_group: &WorkGroup,
        in_order: bool,
        abort: &mut oneshot::Receiver<()>,
    ) -> Result<Option<AsyncDefer>> {
        let trace_id = self.query_tracker.trace_id();
        let lock = self.lock(&work_group.to_string()).await?;

        let admitted = self.admit_with_room(work_group, in_order, abort).await;

        match dist_lock::unlock_with_trace_id(trace_id, &lock).await {
            Ok(()) => admitted,
            // Dropping the admitted place frees it.
            Err(e) if matches!(admitted, Ok(Some(_))) => Err(e),
            Err(e) => {
                log::warn!(
                    "[trace_id {trace_id}] search: unlock failed after a refused attempt: {e}"
                );
                admitted
            }
        }
    }

    #[cfg(feature = "enterprise")]
    async fn admit_with_room(
        &self,
        work_group: &WorkGroup,
        in_order: bool,
        abort: &mut oneshot::Receiver<()>,
    ) -> Result<Option<AsyncDefer>> {
        if in_order {
            self.wait_for_room(work_group, abort).await?;
        } else if self.need_wait(work_group).await?.0 {
            return Ok(None);
        }

        self.check_canceled(abort)?;
        self.insert(work_group).await.map(Some)
    }

    /// Polls the group's limits until they have room for the search.
    #[cfg(feature = "enterprise")]
    async fn wait_for_room(
        &self,
        work_group: &WorkGroup,
        abort: &mut oneshot::Receiver<()>,
    ) -> Result<()> {
        let (trace_id, caller) = (self.query_tracker.trace_id(), self.caller);
        let mut waited = false;
        loop {
            // A cancel may have come while the search waited for the queue lock.
            self.check_canceled(abort)?;
            if Instant::now() >= self.deadline {
                return Err(self.timed_out());
            }

            let (wait, status) = self.need_wait(work_group).await?;
            if !wait {
                if waited {
                    log::info!(
                        "[trace_id {trace_id}] {caller}: approved in work_group: {status:?}"
                    );
                }
                return Ok(());
            }
            if !waited {
                log::info!("[trace_id {trace_id}] {caller}: waiting in work_group: {status:?}");
                waited = true;
            }

            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(100)) => {}
                _ = &mut *abort => return Err(self.canceled("waiting in queue was canceled")),
            }
        }
    }

    #[cfg(feature = "enterprise")]
    async fn need_wait(&self, work_group: &WorkGroup) -> Result<(bool, ConcurrencyStatus)> {
        work_group
            .need_wait(Some(self.org_id), self.user_id, self.search_type)
            .await
            .map_err(|e| Error::Message(e.to_string()))
    }

    /// Inserts the queue row with its release guard armed first, so a search dropped after the
    /// insert still frees its place.
    #[cfg(feature = "enterprise")]
    async fn insert(&self, work_group: &WorkGroup) -> Result<AsyncDefer> {
        let trace_id = self.query_tracker.trace_id();
        let place = AsyncDefer::new({
            let (work_group, trace_id) = (work_group.clone(), trace_id.to_string());
            let (org_id, user_id) = (self.org_id.to_string(), self.user_id.map(str::to_string));
            let caller = self.caller.to_string();
            async move {
                let done = work_group.done(&trace_id, Some(&org_id), user_id.as_deref());
                if let Err(e) = done.await {
                    log::error!(
                        "[trace_id {trace_id}] {caller}->search: failed to release the work group slot: {e:?}"
                    );
                }
            }
        });

        work_group
            .process(trace_id, Some(self.org_id), self.user_id, self.search_type)
            .await
            .map_err(|e| Error::Message(e.to_string()))?;
        Ok(place)
    }

    /// Takes the queue lock of `work_group` before the deadline; `None` when the queue is off.
    async fn lock(&self, work_group: &str) -> Result<Option<dist_lock::Locker>> {
        let cfg = get_config();
        if cfg.common.local_mode || !cfg.common.feature_query_queue_enabled {
            return Ok(None);
        }

        let Some(secs) = secs_left(self.deadline) else {
            return Err(self.timed_out());
        };
        let key = format!("/search/cluster_queue/{work_group}");
        let trace_id = self.query_tracker.trace_id();
        let lock = dist_lock::lock_with_trace_id(trace_id, &key, secs).await;

        // The lock waits whole seconds, so it can also succeed after the deadline.
        if Instant::now() >= self.deadline {
            if let Ok(lock) = &lock
                && let Err(e) = dist_lock::unlock_with_trace_id(trace_id, lock).await
            {
                log::warn!("[trace_id {trace_id}] search: unlock failed after the deadline: {e}");
            }
            return Err(self.timed_out());
        }

        lock.map_err(|e| Error::Message(e.to_string()))
    }

    fn timed_out(&self) -> Error {
        metrics::QUERY_TIMEOUT_NUMS
            .with_label_values(&[self.org_id])
            .inc();
        Error::ErrorCode(ErrorCodes::SearchTimeout(format!(
            "[trace_id {}] {}->search: request timeout in queue",
            self.query_tracker.trace_id(),
            self.caller
        )))
    }

    #[cfg(feature = "enterprise")]
    fn check_canceled(&self, abort: &mut oneshot::Receiver<()>) -> Result<()> {
        match abort.try_recv() {
            Err(oneshot::error::TryRecvError::Empty) => Ok(()),
            _ => Err(self.canceled("waiting in queue was canceled")),
        }
    }

    #[cfg(feature = "enterprise")]
    fn canceled(&self, reason: &str) -> Error {
        let message = format!(
            "[trace_id {}] search->cluster: {reason}",
            self.query_tracker.trace_id()
        );
        log::warn!("{message}");
        Error::ErrorCode(ErrorCodes::SearchCancelQuery(message))
    }
}

/// Whole seconds left before `deadline`, rounded up; `None` once it has passed.
fn secs_left(deadline: Instant) -> Option<u64> {
    let left = deadline.checked_duration_since(Instant::now())?;
    (!left.is_zero()).then(|| (left.as_millis().max(1) as u64).div_ceil(1000))
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::SEARCH_SERVER;

    #[test]
    fn a_queue_timeout_is_a_search_timeout() {
        let registration = SEARCH_SERVER.register_follower("queue_timeout_org", "t-queue-timeout");
        let search = QueuedSearch {
            query_tracker: registration.tracker(),
            org_id: "queue_timeout_org",
            user_id: None,
            search_type: None,
            deadline: Instant::now(),
            caller: "logs",
        };

        let err = search.timed_out();
        assert_eq!(err.http_status(), 408, "{err}");
        assert!(matches!(
            err,
            Error::ErrorCode(ErrorCodes::SearchTimeout(message))
                if message == "[trace_id t-queue-timeout] logs->search: request timeout in queue"
        ));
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
