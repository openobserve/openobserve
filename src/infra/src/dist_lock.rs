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

use crate::{db::nats, errors::Result};

pub struct Locker(LockerStore);

/// Outcome of [`try_lock`]; `Acquired(None)` is local mode, where no lock is needed.
pub enum TryLock {
    Acquired(Option<Locker>),
    Held,
}

enum LockerStore {
    Nats(nats::Locker),
}

impl Locker {
    /// Fails with `Error::LockLost` once the lock is released or lost, or its lease has expired.
    /// It asks no server, so a takeover before the expiry shows only at the next renewal.
    pub fn check(&self) -> Result<()> {
        match &self.0 {
            LockerStore::Nats(locker) => locker.owned_revision().map(|_| ()),
        }
    }

    pub fn key(&self) -> String {
        match self.0 {
            LockerStore::Nats(ref locker) => locker.key.clone(),
        }
    }

    /// Turns `true` once the lock is found taken over by another holder or expired.
    pub fn lost(&self) -> tokio::sync::watch::Receiver<bool> {
        match self.0 {
            LockerStore::Nats(ref locker) => locker.lost_signal(),
        }
    }
}

impl From<nats::Locker> for Locker {
    fn from(locker: nats::Locker) -> Self {
        Self(LockerStore::Nats(locker))
    }
}

#[inline(always)]
pub async fn lock_with_trace_id(
    trace_id: &str,
    key: &str,
    wait_ttl: u64,
) -> Result<Option<Locker>> {
    let lock = lock(key, wait_ttl).await;
    match lock {
        Ok(lock) => {
            log::debug!("[trace_id {trace_id}] fetch lock with key: {key}");
            Ok(lock)
        }
        Err(e) => Err(e),
    }
}

#[inline(always)]
pub async fn unlock_with_trace_id(trace_id: &str, locker: &Option<Locker>) -> Result<()> {
    if locker.is_none() {
        return Ok(());
    }
    let unlock = unlock(locker).await;
    match unlock {
        Ok(_) => {
            log::debug!(
                "[trace_id {trace_id}] release lock with key: {:?}",
                locker.as_ref().map(|l| l.key()).unwrap_or_default()
            );
            Ok(())
        }
        Err(e) => Err(e),
    }
}

/// lock key in nats, wait_ttl is 0 means the nats `lock_wait_timeout` default, not forever
#[inline(always)]
pub async fn lock(key: &str, wait_ttl: u64) -> Result<Option<Locker>> {
    let cfg = config::get_config();
    if cfg.common.local_mode {
        return Ok(None);
    }

    let mut lock = nats::Locker::new(key);
    lock.lock(wait_ttl).await?;
    Ok(Some(lock.into()))
}

/// Takes the lock without waiting, for periodic jobs that skip a pass another node is running.
pub async fn try_lock(key: &str) -> Result<TryLock> {
    if config::get_config().common.local_mode {
        return Ok(TryLock::Acquired(None));
    }

    let mut lock = nats::Locker::new(key);
    Ok(if lock.try_lock().await? {
        TryLock::Acquired(Some(lock.into()))
    } else {
        TryLock::Held
    })
}

pub async fn unlock(locker: &Option<Locker>) -> Result<()> {
    if let Some(locker) = locker {
        match &locker.0 {
            LockerStore::Nats(locker) => locker.unlock().await,
        }
    } else {
        Ok(())
    }
}
