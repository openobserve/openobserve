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

//! Own test binary: a drain needs the process-wide config, WAL directory, meta store and jobs.

#![cfg(feature = "enterprise")]

use std::{
    path::Path,
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};

use arrow_schema::{DataType, Field, Schema};
use config::{
    TIMESTAMP_COL_NAME,
    cluster::LOCAL_NODE_STATUS,
    meta::{
        cluster::{Node, NodeStatus, Role},
        stream::StreamType,
    },
    utils::time::now_micros,
};
use o2_enterprise::enterprise::drain;
use openobserve_jobs::job::files;

const ORG: &str = "default";
const STREAM: &str = "drain_test";
/// Far below the file age limit (600 s) that a drain must not wait for.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(60);

async fn setup(data_dir: &Path) {
    let dir = format!("{}/", data_dir.display());
    // SAFETY: set before any thread reads the config, which is loaded once on first use.
    unsafe {
        std::env::set_var("ZO_LOCAL_MODE", "true");
        std::env::set_var("ZO_META_STORE", "sqlite");
        std::env::set_var("ZO_DATA_DIR", &dir);
        std::env::set_var("ZO_DATA_DB_DIR", format!("{dir}db/"));
        std::env::set_var("ZO_DATA_WAL_DIR", format!("{dir}wal/"));
        std::env::set_var("ZO_MAX_FILE_RETENTION_TIME", "600");
        std::env::set_var("ZO_MEM_PERSIST_INTERVAL", "1");
    }
    infra::db::create_table().await.unwrap();
    infra::db_init().await.unwrap();
    infra::table::migrate().await.unwrap();
    infra::init().await.unwrap();
    ingester::init().await.unwrap();
    files::run().await.unwrap();
}

/// Ingests one row, the way the ingestion endpoints hand it to the ingester.
async fn write_row(org: &str, stream_type: StreamType) {
    let now = now_micros();
    let schema = Schema::new(vec![
        Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
        Field::new("value", DataType::Int64, true),
    ]);
    infra::schema::merge(org, STREAM, stream_type, &schema, Some(now))
        .await
        .unwrap();
    let row = serde_json::json!({ TIMESTAMP_COL_NAME: now, "value": 1 });
    let hour = chrono::DateTime::from_timestamp_micros(now).unwrap();
    let entry = ingester::Entry {
        org_id: org.into(),
        stream: STREAM.into(),
        schema_key: "2adf99cbc1277d5c".into(),
        partition_key: hour.format("%Y/%m/%d/%H").to_string().into(),
        data: vec![Arc::new(row)],
        ..Default::default()
    };
    ingester::get_writer(0, org, stream_type.as_str(), STREAM)
        .await
        .write(Arc::new(schema), entry, false)
        .await
        .unwrap();
}

/// Leaves rows in the WAL the way the shutdown does with the server's own buffered rows.
async fn write_shutdown_rows() {
    write_row(ORG, StreamType::Logs).await;
    write_row(ORG, StreamType::Metrics).await;
    ingester::flush_all().await.unwrap();
}

async fn wait_until_ready() {
    let start = Instant::now();
    loop {
        let status = drain::get_drain_status(true).await.unwrap();
        if status.ready_for_shutdown {
            return;
        }
        assert!(
            start.elapsed() < DRAIN_TIMEOUT,
            "not drained: {}",
            serde_json::to_string(&status).unwrap()
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn files_left(dir: &Path) -> Vec<String> {
    let mut left = Vec::new();
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() {
            left.extend(files_left(&path));
        } else if path
            .extension()
            .is_some_and(|e| e == "parquet" || e == "pack")
        {
            left.push(path.display().to_string());
        }
    }
    left
}

async fn uploaded_rows(stream_type: StreamType) -> i64 {
    let prefix = format!("files/{ORG}/{stream_type}/{STREAM}/");
    let files = infra::file_list::list().await.unwrap();
    files
        .iter()
        .filter(|f| f.key.starts_with(&prefix))
        .map(|f| f.meta.records)
        .sum()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_drained_ingester_is_ready_only_after_every_row_is_uploaded() {
    let data_dir = std::env::temp_dir().join(format!("o2-ingester-drain-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&data_dir);
    setup(&data_dir).await;
    let wal_dir = data_dir.join("wal");

    write_row(ORG, StreamType::Logs).await;
    write_row(ORG, StreamType::Metrics).await;
    ingester::flush_all().await.unwrap();
    drain::set_draining(true);
    let status = drain::get_drain_status(true).await.unwrap();
    assert!(!status.memory_flushed, "flushed rows are still in memory");
    assert!(!status.ready_for_shutdown);

    wait_until_ready().await;
    assert_eq!(files_left(&wal_dir), Vec::<String>::new());
    assert_eq!(uploaded_rows(StreamType::Logs).await, 1);
    assert_eq!(uploaded_rows(StreamType::Metrics).await, 1);

    // a request that was in flight when the node was disabled
    write_row(ORG, StreamType::Logs).await;
    write_row(ORG, StreamType::Metrics).await;
    let status = drain::get_drain_status(true).await.unwrap();
    assert!(!status.ready_for_shutdown, "late rows make it unready");

    wait_until_ready().await;
    assert_eq!(files_left(&wal_dir), Vec::<String>::new());
    assert_eq!(uploaded_rows(StreamType::Logs).await, 2);
    assert_eq!(uploaded_rows(StreamType::Metrics).await, 2);

    // SIGTERM sets a cluster node offline, which ends the job that writes memtables to files
    LOCAL_NODE_STATUS.store(NodeStatus::Offline as _, Ordering::Release);
    tokio::time::sleep(Duration::from_secs(3)).await;
    // this was the last ingester, so the node list holds other roles only
    infra::cluster::add_node_to_cache(Node {
        role: vec![Role::Querier],
        status: NodeStatus::Online,
        ..Default::default()
    })
    .await;
    write_shutdown_rows().await;
    files::finish_drain().await;
    assert!(ingester::pending_data().await.unwrap().is_empty());
    assert_eq!(uploaded_rows(StreamType::Logs).await, 3);
    assert_eq!(uploaded_rows(StreamType::Metrics).await, 3);

    // a table that cannot be written does not hold back the others, and is tried again
    let blocker = wal_dir.join("files/blocked");
    std::fs::write(&blocker, b"not a directory").unwrap();
    write_row("blocked", StreamType::Logs).await;
    ingester::flush_all().await.unwrap();
    write_shutdown_rows().await;
    let stopping = tokio::spawn(files::finish_drain());
    while uploaded_rows(StreamType::Logs).await + uploaded_rows(StreamType::Metrics).await < 8 {
        assert!(!stopping.is_finished(), "gave up on the other tables");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    std::fs::remove_file(&blocker).unwrap();
    stopping.await.unwrap();
    assert!(ingester::pending_data().await.unwrap().is_empty());

    // without a drain the next start replays the WAL, so the shutdown leaves it alone
    drain::set_draining(false);
    write_shutdown_rows().await;
    files::finish_drain().await;
    let left = ingester::PendingData {
        memtables: 2,
        wal_files: 2,
        ..Default::default()
    };
    assert_eq!(ingester::pending_data().await.unwrap(), left);
    let _ = std::fs::remove_dir_all(&data_dir);
}
