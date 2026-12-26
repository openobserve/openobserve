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

//! Drain mode of an ingester, which also waits for rows of remote pipeline destinations.

use std::time::{Duration, Instant};

use o2_enterprise::enterprise::drain::{self, DrainStatusResponse};
use parking_lot::Mutex;

use crate::pipeline::batch_execution::pending_remote_rows;

/// A destination that stays down must not hold a scale-down for ever.
/// The export retries 78 s and 390 s after a first failure, both within this limit.
const REMOTE_WAIT_LIMIT: Duration = Duration::from_secs(600);

static DRAIN_START: Mutex<Option<Instant>> = Mutex::new(None);

/// Turns the drain mode on or off; a repeated start keeps the time of the first one.
pub fn set_draining(draining: bool) {
    {
        let mut start = DRAIN_START.lock();
        *start = draining.then(|| start.unwrap_or_else(Instant::now));
    }
    drain::set_draining(draining);
}

pub async fn get_drain_status(
    is_ingester: bool,
    now: Instant,
) -> Result<DrainStatusResponse, anyhow::Error> {
    let mut status = drain::get_drain_status(is_ingester).await?;
    if status.is_draining {
        let remote = remote_rows_to_wait_for(now).await?;
        status.pending_wal_files += remote;
        status.ready_for_shutdown &= remote == 0;
    }
    Ok(status)
}

/// Counts buffers and files with rows a remote destination does not have yet.
/// It is 0 once the drain has run for [REMOTE_WAIT_LIMIT], with an error in the log.
pub async fn remote_rows_to_wait_for(now: Instant) -> Result<usize, anyhow::Error> {
    let pending = pending_remote_rows().await;
    let waited = DRAIN_START
        .lock()
        .map_or(Duration::ZERO, |start| now.duration_since(start));
    if waited < REMOTE_WAIT_LIMIT {
        return pending;
    }
    let left = match pending {
        Ok(0) => return Ok(0),
        Ok(count) => format!("{count} files or buffers"),
        Err(e) => format!("an unknown number of files, {e}"),
    };
    log::error!(
        "[DRAIN] Not waiting any longer for remote pipeline destinations that did not take all rows within {}s. Left in {}: {left}",
        waited.as_secs(),
        config::get_config().pipeline.remote_stream_wal_dir
    );
    Ok(0)
}
