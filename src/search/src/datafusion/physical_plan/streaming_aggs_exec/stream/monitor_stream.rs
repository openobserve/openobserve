// Copyright 2025 OpenObserve Inc.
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

use std::{
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
};

use arrow::{array::RecordBatch, datatypes::SchemaRef};
use datafusion::{
    common::Result,
    error::DataFusionError,
    execution::{RecordBatchStream, SendableRecordBatchStream},
};
use futures::{Stream, StreamExt};
use futures_util::ready;
use parking_lot::Mutex;

use crate::datafusion::physical_plan::streaming_aggs_exec::{
    files::{
        cache_record_batches_to_disk, generate_aggregation_cache_file_name, get_cache_file_path,
    },
    merge::cache_buf::CacheBuf,
    state::{StreamingAggsState, WindowFile},
};

pub(crate) struct MonitorStream {
    state: Arc<StreamingAggsState>,
    window: WindowFile,
    range: [i64; 2],
    schema: SchemaRef,
    stream: SendableRecordBatchStream,
    root_cache_buf: Arc<Mutex<CacheBuf>>,
    done: bool,
    remote_partial_errs: Vec<Arc<Mutex<String>>>,
}

impl MonitorStream {
    pub(crate) fn new(
        state: Arc<StreamingAggsState>,
        window: WindowFile,
        range: [i64; 2],
        root_cache_buf: Arc<Mutex<CacheBuf>>,
        stream: SendableRecordBatchStream,
        remote_partial_errs: Vec<Arc<Mutex<String>>>,
    ) -> Self {
        Self {
            state,
            window,
            range,
            schema: stream.schema(),
            stream,
            root_cache_buf,
            done: false,
            remote_partial_errs,
        }
    }

    fn has_remote_partial_err(&self) -> bool {
        self.remote_partial_errs
            .iter()
            .any(|err| !err.lock().is_empty())
    }

    /// Counts this partition as done; the last one writes the window to the cache.
    fn finish_partition(&mut self) -> Result<()> {
        if !self.root_cache_buf.lock().finish_partition() {
            return Ok(());
        }

        // A failed remote node ends its stream cleanly; keep its window query-local so later
        // slices of this search still add it, but no other query reuses it.
        let mut window = self.window;
        if matches!(window, WindowFile::Durable { .. }) && self.has_remote_partial_err() {
            log::warn!(
                "[streaming_id: {}] a remote node returned a partial error, not caching the window for other queries",
                self.state.id
            );
            window = window.without_remote_data();
        }
        if window == WindowFile::Skip {
            return Ok(());
        }

        let durable = matches!(window, WindowFile::Durable { .. });
        let file_name = generate_aggregation_cache_file_name(
            &self.state.id,
            self.range[0],
            self.range[1],
            durable,
        );
        let file_path = get_cache_file_path(&self.state.cache_dir, &file_name);
        let records = self.root_cache_buf.lock().take_data();
        let start = std::time::Instant::now();
        let written = cache_record_batches_to_disk(
            &self.state.id,
            &file_path,
            self.schema.clone(),
            records,
            self.state.overwrite_cache,
        );
        log::info!(
            "[streaming_id: {}] cache_record_batches_to_disk time: {} ms",
            self.state.id,
            start.elapsed().as_millis()
        );

        match written {
            Ok(()) => self.state.add_file(&file_path, !durable),
            // Later slices merge every window, so a lost one would silently undercount them.
            Err(e) if window.read_later() => {
                return Err(DataFusionError::Execution(format!(
                    "[streaming_id: {}] failed to write the window {file_path}: {e}",
                    self.state.id
                )));
            }
            Err(e) => log::error!(
                "[streaming_id: {}] Error caching streaming aggs record batches to disk file: {file_path}, error: {e:?}",
                self.state.id
            ),
        }
        Ok(())
    }
}

impl Stream for MonitorStream {
    type Item = Result<RecordBatch>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if self.done {
            return Poll::Ready(None);
        }

        let res = ready!(self.stream.poll_next_unpin(cx));

        Poll::Ready(match res {
            Some(Ok(record_batch)) => {
                self.root_cache_buf
                    .lock()
                    .append_data(Arc::new(record_batch.clone()));
                Some(Ok(record_batch))
            }
            None => {
                self.done = true;
                self.finish_partition().err().map(Err)
            }
            Some(Err(e)) => {
                // A failed partition must never complete or publish a partial cache entry.
                self.done = true;
                log::error!(
                    "[streaming_id: {}] Error in MonitorStream: {e}",
                    self.state.id
                );
                Some(Err(e))
            }
        })
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        self.stream.size_hint()
    }
}

impl RecordBatchStream for MonitorStream {
    /// Get the schema
    fn schema(&self) -> SchemaRef {
        Arc::clone(&self.schema)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::datatypes::Schema;
    use datafusion::physical_plan::{memory::MemoryStream, stream::RecordBatchStreamAdapter};

    use super::*;
    use crate::datafusion::physical_plan::streaming_aggs_exec::state::{
        SliceSource, StreamingAggsSlice,
    };

    fn state(id: &str, dir: &str) -> Arc<StreamingAggsState> {
        let state = StreamingAggsState::new(id.to_string(), dir.to_string(), None, false);
        Arc::new(state)
    }

    #[tokio::test]
    async fn test_failed_partition_does_not_complete_cache() {
        let schema = Arc::new(Schema::empty());
        let cache = Arc::new(Mutex::new(CacheBuf::new(1)));
        let input = Box::pin(RecordBatchStreamAdapter::new(
            schema.clone(),
            futures::stream::iter([Err(DataFusionError::Execution(
                "failed input partition".to_string(),
            ))]),
        ));
        let mut stream = MonitorStream::new(
            state("failed-partition", "failed-partition"),
            WindowFile::Durable { read_later: true },
            [0, 1],
            cache.clone(),
            input,
            vec![],
        );
        assert!(stream.next().await.unwrap().is_err());
        assert!(stream.next().await.is_none());
        // The failed partition was not counted, so the only partition is still pending.
        assert!(cache.lock().finish_partition());
    }

    #[tokio::test]
    async fn test_remote_partial_err_keeps_window_query_local() {
        async fn run(
            label: &str,
            window: WindowFile,
            partial_err: &str,
        ) -> (Arc<StreamingAggsState>, String, String) {
            let schema = Arc::new(Schema::empty());
            let cache = Arc::new(Mutex::new(CacheBuf::new(1)));
            let id = format!("monitor_{label}_{}", config::ider::generate());
            let (start, end) = (0, 60_000_000);
            let dir = format!("org_t/logs/{id}/1");
            let path = |durable| {
                let name = generate_aggregation_cache_file_name(&id, start, end, durable);
                infra::cache::file_data::disk::get_file_path(&get_cache_file_path(&dir, &name))
                    .unwrap()
            };
            let (durable, tmp) = (path(true), path(false));
            let state = state(&id, &dir);
            let input = Box::pin(MemoryStream::try_new(vec![], schema, None).unwrap());
            let errs = vec![Arc::new(Mutex::new(partial_err.to_string()))];
            let mut stream =
                MonitorStream::new(Arc::clone(&state), window, [start, end], cache, input, errs);
            assert!(stream.next().await.is_none());
            (state, durable, tmp)
        }
        let exists = |p: &str| std::path::Path::new(p).exists();
        let durable_window = |read_later| WindowFile::Durable { read_later };

        let (state, durable, tmp) = run("remote_ok", durable_window(true), "").await;
        assert!(exists(&durable) && !exists(&tmp));
        drop(state);
        assert!(exists(&durable));
        let _ = std::fs::remove_file(&durable);

        let (state, durable, tmp) = run("remote_err", durable_window(true), "node down").await;
        assert!(!exists(&durable) && exists(&tmp));
        assert_eq!(state.files().len(), 1);
        drop(state);
        assert!(!exists(&tmp));

        // A site skipped before planning leaves no remote error, so its slice is downgraded.
        let skipped = StreamingAggsSlice {
            state: self::state("skipped", "skipped"),
            range: [0, 1],
            source: SliceSource::Run(durable_window(true)),
            slice_only: false,
        }
        .without_remote_data();
        let SliceSource::Run(window) = skipped.source else {
            unreachable!()
        };
        let (state, durable, tmp) = run("site_skipped", window, "").await;
        assert!(!exists(&durable) && exists(&tmp));
        drop(state);
        assert!(!exists(&tmp));

        // The last slice's window has no later reader, so a partial one is not written at all.
        let (state, durable, tmp) =
            run("remote_err_last", durable_window(false), "node down").await;
        assert!(!exists(&durable) && !exists(&tmp));
        assert!(state.files().is_empty());
    }

    #[tokio::test]
    async fn test_skipped_window_writes_nothing() {
        let id = format!("monitor_skip_{}", config::ider::generate());
        let dir = format!("org_t/logs/{id}/1");
        let state = state(&id, &dir);
        let input =
            Box::pin(MemoryStream::try_new(vec![], Arc::new(Schema::empty()), None).unwrap());
        let cache = Arc::new(Mutex::new(CacheBuf::new(1)));
        let mut stream = MonitorStream::new(
            Arc::clone(&state),
            WindowFile::Skip,
            [0, 1],
            cache,
            input,
            vec![],
        );
        assert!(stream.next().await.is_none());
        assert!(state.files().is_empty());
    }

    #[tokio::test]
    async fn test_lost_window_fails_only_when_read_later() {
        async fn run(window: WindowFile) -> Option<Result<RecordBatch>> {
            // The disk cache refuses a key that escapes its root, so the write fails.
            let state = state("monitor_lost_window", "../escapes");
            let input =
                Box::pin(MemoryStream::try_new(vec![], Arc::new(Schema::empty()), None).unwrap());
            let cache = Arc::new(Mutex::new(CacheBuf::new(1)));
            let mut stream = MonitorStream::new(state, window, [0, 1], cache, input, vec![]);
            stream.next().await
        }

        assert!(matches!(run(WindowFile::QueryLocal).await, Some(Err(_))));
        assert!(matches!(
            run(WindowFile::Durable { read_later: true }).await,
            Some(Err(_))
        ));
        assert!(
            run(WindowFile::Durable { read_later: false })
                .await
                .is_none()
        );
    }
}
