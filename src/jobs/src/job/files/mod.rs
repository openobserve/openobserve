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

use std::time::Duration;

use config::{
    FileFormat,
    cluster::{LOCAL_NODE, is_offline},
    ider,
    meta::stream::StreamType,
};
use tokio::sync::Notify;

pub mod broadcast;
pub mod pack;
pub mod parquet;

/// Age after which an empty WAL hour directory is unlikely to receive late data again.
pub(crate) const EMPTY_DIR_GRACE_SECS: u64 = 3600;

/// Pause between two upload rounds in drain mode.
const DRAIN_PUSH_INTERVAL: Duration = Duration::from_secs(1);

/// Caps how long a shutdown waits for object storage or a remote destination that does not answer.
/// Sent remote rows are recorded only every 10 s by default, so it must be longer than that.
const FINISH_DRAIN_TIMEOUT: Duration = Duration::from_secs(15);

/// First pause between two checks of what [finish_drain] still has to upload; it doubles up to
/// [DRAIN_PUSH_INTERVAL], so that failing uploads are not retried in a tight loop.
const FINISH_DRAIN_POLL: Duration = Duration::from_millis(20);

/// Ends the pause between two upload rounds early.
static START_ROUND: Notify = Notify::const_new();

pub async fn run() -> Result<(), anyhow::Error> {
    if !LOCAL_NODE.is_ingester() {
        return Ok(()); // not an ingester, no need to init job
    }

    // load pending delete files to memory cache
    db::file_list::local::load_pending_delete().await?;

    tokio::task::spawn(parquet::run());
    tokio::task::spawn(pack::run());
    tokio::task::spawn(broadcast::run());
    tokio::task::spawn(clean_empty_dirs());

    Ok(())
}

/// Uploads the rows a shutdown wrote to the WAL of a draining node, whose volume may be deleted.
/// Does nothing without a drain: the next start replays the WAL.
pub async fn finish_drain() {
    if !is_draining() {
        return;
    }
    let upload = upload_pending_data();
    if tokio::time::timeout(FINISH_DRAIN_TIMEOUT, upload)
        .await
        .is_ok()
    {
        log::info!("[INGESTER:JOB] Drain finished, the ingester WAL is uploaded");
    } else {
        log::error!(
            "[INGESTER:JOB] Drain not finished within {}s, the rest of the WAL stays on disk",
            FINISH_DRAIN_TIMEOUT.as_secs()
        );
    }
}

/// Whether the node is being emptied, so every file is uploaded whatever its size and age.
fn is_draining() -> bool {
    #[cfg(feature = "enterprise")]
    let draining = o2_enterprise::enterprise::drain::is_draining();
    #[cfg(not(feature = "enterprise"))]
    let draining = false;
    draining
}

/// Waits for the next upload round; false means the upload jobs must stop.
/// A drain never stops them: rows can still arrive, and the node can be enabled again.
async fn wait_next_round() -> bool {
    let pause = if is_draining() {
        // rows that arrived after the drain started would stay in memory until the file age limit
        if let Err(e) = ingester::rotate_non_empty().await {
            log::error!("[INGESTER:JOB] Error rotating memtables while draining: {e}");
        }
        #[cfg(feature = "enterprise")]
        if let Err(e) = openobserve_core::pipeline::batch_execution::flush_all_buffers(true).await {
            log::error!("[INGESTER:JOB] Error flushing remote rows while draining: {e}");
        }
        DRAIN_PUSH_INTERVAL
    } else if is_offline() {
        return false;
    } else {
        Duration::from_secs(config::get_config().limit.file_push_interval)
    };
    tokio::select! {
        () = tokio::time::sleep(pause) => {}
        () = START_ROUND.notified() => {}
    }
    true
}

/// Whether object storage and the remote pipeline destinations have every row of this node.
async fn nothing_pending() -> Result<bool, anyhow::Error> {
    #[cfg(feature = "enterprise")]
    if openobserve_core::drain::remote_rows_to_wait_for(std::time::Instant::now()).await? > 0 {
        return Ok(false);
    }
    Ok(ingester::pending_data().await?.is_empty())
}

/// Uploads until nothing is left; the caller bounds the time.
async fn upload_pending_data() {
    let mut pause = FINISH_DRAIN_POLL;
    loop {
        match nothing_pending().await {
            Ok(true) => return,
            Ok(false) => {}
            Err(e) => log::error!("[INGESTER:JOB] Error reading what is left to upload: {e}"),
        }
        if let Err(e) = ingester::persist_all().await {
            log::error!("[INGESTER:JOB] Error persisting memtables while stopping: {e}");
        }
        START_ROUND.notify_waiters();
        tokio::time::sleep(pause).await;
        pause = (pause * 2).min(DRAIN_PUSH_INTERVAL);
    }
}

async fn clean_empty_dirs() -> Result<(), anyhow::Error> {
    loop {
        if is_offline() {
            break;
        }
        tokio::time::sleep(tokio::time::Duration::from_secs(EMPTY_DIR_GRACE_SECS)).await;
        let last_updated =
            std::time::SystemTime::now() - std::time::Duration::from_secs(EMPTY_DIR_GRACE_SECS);
        let root = format!("{}files/", config::get_config().common.data_wal_dir);
        if let Err(e) = config::utils::async_file::clean_empty_dirs(&root, Some(last_updated)).await
        {
            log::error!("clean_empty_dirs, err: {e}");
        }
    }
    log::info!("job::files::clean_empty_dirs is stopped");
    Ok(())
}

pub fn generate_ingester_storage_file_key(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    wal_file_name: &str,
    file_format: FileFormat,
) -> String {
    // eg: 0/2023/08/21/08/8b8a5451bbe1c44b/ip=1234/7099303408192061440f3XQ2p.json
    let file_columns = wal_file_name.splitn(7, '/').collect::<Vec<&str>>();
    let stream_key = format!("{org_id}/{stream_type}/{stream_name}");
    let file_date = format!(
        "{}/{}/{}/{}",
        file_columns[1], file_columns[2], file_columns[3], file_columns[4]
    );
    // let hash_id = file_columns[5].to_string();
    let file_name = file_columns.last().unwrap().to_string();
    let file_name_pos = file_name.rfind('/').unwrap_or_default();
    let id = ider::generate_file_name();
    let file_name = if file_name_pos == 0 {
        id
    } else {
        format!("{}/{}", &file_name[..file_name_pos], id)
    };
    format!(
        "files/{stream_key}/{file_date}/{file_name}{}",
        file_format.extension()
    )
}

#[cfg(test)]
mod tests {
    use config::{FileFormat, meta::stream::StreamType};

    use super::generate_ingester_storage_file_key;

    #[test]
    fn test_ingester_storage_file_key_uses_given_format_extension() {
        let file_name = generate_ingester_storage_file_key(
            "default",
            StreamType::Metrics,
            "quickstart",
            "0/2026/07/02/12/hash/service_name=ingester/source.json",
            FileFormat::Parquet,
        );

        assert!(
            file_name.starts_with(
                "files/default/metrics/quickstart/2026/07/02/12/service_name=ingester/"
            )
        );
        assert!(file_name.ends_with(".parquet"));

        let file_name = generate_ingester_storage_file_key(
            "default",
            StreamType::Logs,
            "quickstart",
            "0/2026/07/02/12/hash/service_name=ingester/source.json",
            FileFormat::Vortex,
        );
        assert!(file_name.ends_with(".vortex"));
    }
}
