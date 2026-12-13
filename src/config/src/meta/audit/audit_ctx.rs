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

//! Setting and carrying the task-local actor that `record_change` reads.

use std::{cell::RefCell, future::Future};

use tokio::task::JoinHandle;

use super::{AUDIT_CTX, AuditCtx};

/// Runs `fut` as `ctx`'s actor.
// Not `async`: an async wrapper stores `fut` twice, enough to overflow the sign-in stack.
pub fn scope<F: Future>(ctx: AuditCtx, fut: F) -> impl Future<Output = F::Output> {
    AUDIT_CTX.scope(RefCell::new(ctx), fut)
}

/// `tokio::spawn` that keeps the caller's actor; a plain spawn drops the task-local.
pub fn spawn<F>(fut: F) -> JoinHandle<F::Output>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    match current() {
        Some(ctx) => tokio::spawn(AUDIT_CTX.scope(RefCell::new(ctx), fut)),
        None => tokio::spawn(fut),
    }
}

/// The running task's actor, or `None` outside every scope.
pub fn current() -> Option<AuditCtx> {
    AUDIT_CTX.try_with(|ctx| ctx.borrow().clone()).ok()
}

/// Gives the running scope a fresh `trace_id`, so each run of a loop is its own cause.
pub fn new_trace() {
    let _ = AUDIT_CTX.try_with(|ctx| ctx.borrow_mut().trace_id = crate::ider::generate_trace_id());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_spawned_task_keeps_the_actor_and_a_plain_one_does_not() {
        let ctx = AuditCtx::job("red_insights", "t-1");
        let (kept, plain) = scope(ctx.clone(), async {
            new_trace();
            let kept = spawn(async { current() }).await.unwrap();
            let plain = tokio::spawn(async { current() }).await.unwrap();
            (kept, plain)
        })
        .await;

        let kept = kept.expect("actor carried into the task");
        assert_eq!(
            (kept.actor.as_str(), kept.channel),
            ("red_insights", ctx.channel)
        );
        assert_ne!(
            kept.trace_id, "t-1",
            "new_trace replaced the run's trace id"
        );
        assert!(plain.is_none());
        assert!(current().is_none());
    }
}
