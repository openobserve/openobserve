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

//! OpenFGA writes made inside an SSO sign-in's guarded provisioning, held back until its
//! meta-DB writes have committed and its users row has passed the final check.

use std::{future::Future, sync::Mutex};

use futures::future::BoxFuture;

tokio::task_local! {
    static HELD: Mutex<Queues>;
}

type Write = Box<dyn FnOnce() -> BoxFuture<'static, anyhow::Result<()>> + Send>;

/// The OpenFGA writes [`hold`] kept back, in the order they were made.
#[must_use]
pub struct Held(Queues);

impl Held {
    /// The subject whose membership tuples the sign-in rebuilds from its committed rows, and
    /// whether it also gets the tuple that lets it list its orgs.
    pub fn reconcile(&self) -> Option<(String, bool)> {
        self.0.reconcile.clone()
    }

    pub fn is_empty(&self) -> bool {
        self.0.reconcile.is_none() && self.0.writes.is_empty() && self.0.memberships.is_empty()
    }

    /// Drops every held write but the reconcile: after a failed provisioning a held grant can
    /// name a membership that never committed.
    pub fn without_grants(self) -> Self {
        Self(Queues {
            reconcile: self.0.reconcile,
            ..Queues::default()
        })
    }

    /// Runs the held writes in order, each even after an earlier one fails, and returns the first
    /// failure; membership grants only when no reconcile rebuilds them from the committed rows.
    pub async fn apply(self) -> anyhow::Result<()> {
        let memberships = if self.0.reconcile.is_some() {
            vec![]
        } else {
            self.0.memberships
        };
        let granted = run_all(memberships).await;
        let written = run_all(self.0.writes).await;
        granted.and(written)
    }
}

#[derive(Default)]
struct Queues {
    writes: Vec<Write>,
    memberships: Vec<Write>,
    reconcile: Option<(String, bool)>,
}

/// Runs `fut`, holding back every OpenFGA write it makes through [`run_or_defer`] or
/// [`grant_membership`].
pub async fn hold<F: Future>(fut: F) -> (F::Output, Held) {
    HELD.scope(Mutex::new(Queues::default()), async {
        let out = fut.await;
        let held = HELD.with(|held| std::mem::take(&mut *lock(held)));
        (out, Held(held))
    })
    .await
}

/// Runs the OpenFGA write `write` now, or inside [`hold`] queues it and returns `Ok`.
pub async fn run_or_defer<F, Fut>(write: F) -> anyhow::Result<()>
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
{
    defer(write, false).await
}

/// As [`run_or_defer`] for a write of base-role membership tuples only, which a sign-in that
/// reconciles drops: they could be older than the rows its reconcile reads.
pub async fn grant_membership<F, Fut>(write: F) -> anyhow::Result<()>
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
{
    defer(write, true).await
}

/// Inside [`hold`], has the sign-in rebuild `subject`'s membership tuples from its committed rows.
pub fn reconcile_memberships_of(subject: &str, user_tuple: bool) {
    let _ = HELD.try_with(|held| lock(held).reconcile = Some((subject.to_string(), user_tuple)));
}

/// As [`reconcile_memberships_of`] without the orgs-list tuple, keeping a reconcile already asked.
pub fn reconcile_memberships_kept(subject: &str) {
    let _ = HELD.try_with(|held| {
        lock(held)
            .reconcile
            .get_or_insert_with(|| (subject.to_string(), false));
    });
}

async fn defer<F, Fut>(write: F, membership: bool) -> anyhow::Result<()>
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
{
    if HELD.try_with(|_| ()).is_err() {
        return write().await;
    }
    let write: Write = Box::new(move || Box::pin(write()));
    HELD.with(|held| {
        let mut queues = lock(held);
        if membership {
            queues.memberships.push(write);
        } else {
            queues.writes.push(write);
        }
    });
    Ok(())
}

async fn run_all(writes: Vec<Write>) -> anyhow::Result<()> {
    let mut first_failure = None;
    for write in writes {
        if let Err(e) = write().await {
            log::error!("[SSO] OpenFGA write after commit failed: {e}");
            first_failure.get_or_insert(e);
        }
    }
    first_failure.map_or(Ok(()), Err)
}

fn lock(held: &Mutex<Queues>) -> std::sync::MutexGuard<'_, Queues> {
    held.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}
