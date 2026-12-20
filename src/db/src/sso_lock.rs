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

//! Serializes the writers of one email's sign-in methods and of one domain's bound connector.

use std::{future::Future, sync::Arc, time::Duration};

use infra::{dist_lock, local_lock};

tokio::task_local! {
    static FENCE: Arc<Fence>;
}

/// How long a writer waits for another one before it gives up with [`WritersBusy`].
pub const LOCK_WAIT: Duration = Duration::from_secs(10);
// Keys hash into stripes so the per-key tables of the local and the NATS locks stay bounded.
const EMAIL_STRIPES: u64 = 1024;
const DOMAIN_STRIPES: u64 = 256;
const KEY_STRIPES: u64 = 1024;
const LOCK_PREFIX: &str = "/sso_binding_lock/";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LockKey<'a> {
    /// Always taken before any email key, so no two writers wait on each other.
    Domain(&'a str),
    Email(&'a str),
    /// One replicated store key, taken last and only by the outbox, from its entry to its send.
    Key(&'a str),
}

impl LockKey<'_> {
    fn path(self) -> (u8, u64, String) {
        let (rank, kind, name, stripes) = match self {
            Self::Domain(domain) => (0, "domain", normalize_domain(domain), DOMAIN_STRIPES),
            Self::Email(email) => (
                1,
                "email",
                crate::sso_binding::normalize_email(email),
                EMAIL_STRIPES,
            ),
            Self::Key(key) => (2, "key", key.to_string(), KEY_STRIPES),
        };
        let digest = sha256::digest(name.as_str());
        let stripe = u64::from_str_radix(&digest[..16], 16).unwrap_or_default() % stripes;
        (rank, stripe, format!("{LOCK_PREFIX}{kind}/{stripe}"))
    }
}

/// Another writer held the lock past the wait; nothing was written and a retry may pass.
#[derive(Debug)]
pub struct WritersBusy;

impl std::fmt::Display for WritersBusy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("another change to these sign-in methods is running; try again")
    }
}

impl std::error::Error for WritersBusy {}

enum Held {
    Local(tokio::sync::OwnedMutexGuard<bool>),
    Distributed(Arc<Option<dist_lock::Locker>>),
}

/// The leases a running writer holds, and those of the writer it runs inside.
#[derive(Default)]
struct Fence {
    outer: Option<Arc<Fence>>,
    leases: Vec<Arc<Option<dist_lock::Locker>>>,
    paths: Vec<String>,
    /// Set by tests, which hold only local locks, to stand in for an expired lease.
    lost: std::sync::atomic::AtomicBool,
}

impl Fence {
    fn holds(&self, path: &str) -> bool {
        self.paths.iter().any(|held| held == path)
            || self.outer.as_deref().is_some_and(|outer| outer.holds(path))
    }

    async fn check(&self) -> anyhow::Result<()> {
        let mut next = Some(self);
        while let Some(fence) = next {
            if fence.lost.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(WritersBusy.into());
            }
            for locker in fence
                .leases
                .iter()
                .filter_map(|lease| lease.as_ref().as_ref())
            {
                let lost = *locker.lost().borrow();
                if lost || locker.owned_revision().await.is_err() {
                    log::warn!(
                        "[SSO] the writer lock {} was lost before a commit",
                        locker.key()
                    );
                    return Err(WritersBusy.into());
                }
            }
            next = fence.outer.as_deref();
        }
        Ok(())
    }
}

/// The domain the domain rule reads for an email, `None` without one.
pub fn email_domain(email: &str) -> Option<String> {
    let (_, domain) = email.rsplit_once('@')?;
    let domain = normalize_domain(domain);
    (!domain.is_empty()).then_some(domain)
}

/// Refuses with [`WritersBusy`] once a lock the running writer holds expired or was taken over,
/// so a stalled holder never commits after another writer took its lock; outside one, a no-op.
pub async fn fence() -> anyhow::Result<()> {
    match FENCE.try_with(Arc::clone) {
        Ok(fence) => fence.check().await,
        Err(_) => Ok(()),
    }
}

/// Runs `work` holding every key, released whatever it returns.
pub async fn serialized<T>(
    keys: &[LockKey<'_>],
    work: impl Future<Output = anyhow::Result<T>>,
) -> anyhow::Result<T> {
    serialized_within(keys, LOCK_WAIT, work).await
}

pub(crate) async fn serialized_within<T>(
    keys: &[LockKey<'_>],
    wait: Duration,
    work: impl Future<Output = anyhow::Result<T>>,
) -> anyhow::Result<T> {
    let mut paths: Vec<(u8, u64, String)> = keys.iter().map(|key| key.path()).collect();
    paths.sort();
    paths.dedup();
    let outer = FENCE.try_with(Arc::clone).ok();
    // The locks are not reentrant: a writer nested in one that holds a path must not wait on it.
    paths.retain(|(_, _, path)| !outer.as_deref().is_some_and(|fence| fence.holds(path)));
    let mut held = Vec::with_capacity(paths.len());
    for (_, _, path) in &paths {
        match acquire(path, wait).await {
            Ok(lock) => held.push(lock),
            Err(e) => {
                log::warn!("[SSO] the writer lock {path} stayed taken: {e}");
                release(held).await;
                return Err(WritersBusy.into());
            }
        }
    }
    let leases = held
        .iter()
        .filter_map(|lock| match lock {
            Held::Distributed(lease) => Some(Arc::clone(lease)),
            Held::Local(_) => None,
        })
        .collect();
    let fence = Fence {
        outer,
        leases,
        paths: paths.into_iter().map(|(_, _, path)| path).collect(),
        ..Default::default()
    };
    let outcome = FENCE.scope(Arc::new(fence), work).await;
    release(held).await;
    outcome
}

/// Marks the leases of the running writer lost, as an expired NATS lease would be.
#[cfg(test)]
pub(crate) fn lose_leases() {
    let _ = FENCE.try_with(|fence| fence.lost.store(true, std::sync::atomic::Ordering::SeqCst));
}

async fn acquire(path: &str, wait: Duration) -> anyhow::Result<Held> {
    // `dist_lock` takes no lock at all in local mode, so a single node serializes in process.
    if config::get_config().common.local_mode {
        let holder = local_lock::lock(path).await?;
        let guard = tokio::time::timeout(wait, holder.lock_owned())
            .await
            .map_err(|_| anyhow::anyhow!("not free within {}ms", wait.as_millis()))?;
        return Ok(Held::Local(guard));
    }
    Ok(Held::Distributed(Arc::new(
        dist_lock::lock(path, wait.as_secs().max(1)).await?,
    )))
}

async fn release(held: Vec<Held>) {
    for lock in held.into_iter().rev() {
        match lock {
            Held::Local(guard) => drop(guard),
            Held::Distributed(locker) => {
                if let Err(e) = dist_lock::unlock(locker.as_ref()).await {
                    log::error!("[SSO] releasing a writer lock failed: {e}");
                }
            }
        }
    }
}

pub(crate) fn normalize_domain(domain: &str) -> String {
    domain.trim().trim_end_matches('.').to_ascii_lowercase()
}
