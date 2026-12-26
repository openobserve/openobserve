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

//! Own test binary: a drain needs the process-wide config, WAL directories, meta store and jobs.

#![cfg(feature = "enterprise")]

use std::{
    path::Path,
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    time::{Duration, Instant},
};

use config::{
    meta::{
        destinations::{Destination, Endpoint, Module},
        pipeline::Pipeline,
    },
    utils::time::now_micros,
};
use o2_enterprise::enterprise::{
    drain::DrainStatusResponse, pipeline::pipeline_file_server::PipelineFileServer,
};
use openobserve_core::{drain, pipeline::batch_execution::ExecutablePipeline};
use openobserve_jobs::job::files;
use serde_json::json;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};

const ORG: &str = "default";
const TIMEOUT: Duration = Duration::from_secs(60);

static DESTINATION_UP: AtomicBool = AtomicBool::new(false);
static REFUSED_REQUESTS: AtomicUsize = AtomicUsize::new(0);
static RECEIVED_ROWS: AtomicUsize = AtomicUsize::new(0);

async fn setup(data_dir: &Path) {
    let dir = format!("{}/", data_dir.display());
    // SAFETY: set before any thread reads the config, which is loaded once on first use.
    unsafe {
        std::env::set_var("ZO_LOCAL_MODE", "true");
        std::env::set_var("ZO_META_STORE", "sqlite");
        std::env::set_var("ZO_DATA_DIR", &dir);
        std::env::set_var("ZO_DATA_DB_DIR", format!("{dir}db/"));
        std::env::set_var("ZO_DATA_WAL_DIR", format!("{dir}wal/"));
        std::env::set_var("ZO_PIPELINE_OFFSET_FLUSH_INTERVAL", "1");
        std::env::set_var("ZO_SSRF_ALLOW_LOOPBACK", "true");
    }
    infra::db::create_table().await.unwrap();
    infra::db_init().await.unwrap();
    infra::table::migrate().await.unwrap();
    infra::init().await.unwrap();
    ingester::init().await.unwrap();
    files::run().await.unwrap();
    PipelineFileServer::run().await.unwrap();
}

/// Answers one export request the way the destination does while it is up or down.
async fn answer(stream: TcpStream) -> std::io::Result<()> {
    let mut stream = BufReader::new(stream);
    let mut length = 0;
    loop {
        let mut line = String::new();
        stream.read_line(&mut line).await?;
        if line.trim().is_empty() {
            break;
        }
        if let Some(value) = line.to_lowercase().strip_prefix("content-length:") {
            length = value.trim().parse().unwrap();
        }
    }
    let mut body = vec![0; length];
    stream.read_exact(&mut body).await?;
    let status = if DESTINATION_UP.load(Ordering::SeqCst) {
        let rows: Vec<serde_json::Value> = serde_json::from_slice(&body).unwrap();
        RECEIVED_ROWS.fetch_add(rows.len(), Ordering::SeqCst);
        "200 OK"
    } else {
        REFUSED_REQUESTS.fetch_add(1, Ordering::SeqCst);
        "503 Service Unavailable"
    };
    let answer = format!("HTTP/1.1 {status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
    stream.write_all(answer.as_bytes()).await
}

async fn start_destination() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/rows", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(answer(stream));
        }
    });
    url
}

async fn pipeline_to(url: String) -> ExecutablePipeline {
    let endpoint = Endpoint {
        url,
        ..Default::default()
    };
    let destination = Destination {
        org_id: ORG.into(),
        name: "remote".into(),
        module: Module::Pipeline { endpoint },
        ..Default::default()
    };
    infra::table::destinations::put(destination).await.unwrap();
    let position = json!({ "x": 0, "y": 0 });
    let source = json!({
        "node_type": "stream", "org_id": ORG, "stream_name": "app", "stream_type": "logs",
    });
    let remote = json!({
        "node_type": "remote_stream", "org_id": ORG, "destination_name": "remote",
    });
    let pipeline: Pipeline = serde_json::from_value(json!({
        "pipeline_id": "to-remote", "org": ORG, "name": "to-remote",
        "source": {
            "source_type": "realtime", "org_id": ORG, "stream_name": "app", "stream_type": "logs",
        },
        "nodes": [
            { "id": "in", "io_type": "input", "position": position, "data": source },
            { "id": "out", "io_type": "output", "position": position, "data": remote },
        ],
        "edges": [{ "id": "ein-out", "source": "in", "target": "out" }],
    }))
    .unwrap();
    infra::pipeline::put(&pipeline).await.unwrap();
    ExecutablePipeline::new(&pipeline).await.unwrap()
}

/// Fewer rows than a batch, so they first wait in memory.
async fn ingest_rows(pipeline: &ExecutablePipeline, count: usize) {
    let row = json!({ "_timestamp": now_micros(), "message": "row" });
    pipeline
        .process_batch(ORG, vec![row; count], None)
        .await
        .unwrap();
}

async fn status_after(waited: Duration) -> DrainStatusResponse {
    drain::get_drain_status(true, Instant::now() + waited)
        .await
        .unwrap()
}

async fn wait_for(what: &str, done: impl AsyncFn() -> bool) {
    let start = Instant::now();
    while !done().await {
        assert!(start.elapsed() < TIMEOUT, "timeout: {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_drain_waits_until_the_remote_destination_has_every_row() {
    let data_dir = std::env::temp_dir().join(format!("o2-remote-drain-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&data_dir);
    setup(&data_dir).await;
    let pipeline = pipeline_to(start_destination().await).await;

    // the rows are in memory first, and then in a file the destination refuses
    ingest_rows(&pipeline, 10).await;
    let started = Instant::now();
    drain::set_draining(true);
    let status = status_after(Duration::ZERO).await;
    assert!(!status.ready_for_shutdown, "rows are still in memory");
    wait_for("the export is refused", async || {
        REFUSED_REQUESTS.load(Ordering::SeqCst) > 0
    })
    .await;
    let status = status_after(Duration::ZERO).await;
    assert!(ingester::pending_data().await.unwrap().is_empty());
    assert_eq!(status.pending_wal_files, 1);
    assert!(!status.ready_for_shutdown, "the destination has no row yet");

    // a destination that stays down holds the drain only for a limited time, also if the node is
    // disabled again
    let limit = Duration::from_secs(600);
    assert!(!status_after(limit - TIMEOUT).await.ready_for_shutdown);
    drain::set_draining(true);
    let past_limit = limit - started.elapsed() / 2;
    assert!(status_after(past_limit).await.ready_for_shutdown);

    DESTINATION_UP.store(true, Ordering::SeqCst);
    wait_for("ready for shutdown", async || {
        status_after(Duration::ZERO).await.ready_for_shutdown
    })
    .await;
    assert_eq!(RECEIVED_ROWS.load(Ordering::SeqCst), 10);

    // rows a request or the server itself adds while the node stops
    ingest_rows(&pipeline, 10).await;
    files::finish_drain().await;
    assert_eq!(RECEIVED_ROWS.load(Ordering::SeqCst), 20);

    drain::set_draining(false);
    let _ = std::fs::remove_dir_all(&data_dir);
}
