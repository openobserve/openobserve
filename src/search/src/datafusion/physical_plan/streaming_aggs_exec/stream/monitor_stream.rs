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
    execution::{RecordBatchStream, SendableRecordBatchStream},
};
use futures::{Stream, StreamExt};
use futures_util::ready;
use parking_lot::Mutex;

use crate::datafusion::physical_plan::streaming_aggs_exec::{
    files::{
        RecordBatchCacheRequest, cache_record_batches_to_disk,
        generate_aggregation_cache_file_name, get_cache_file_path,
    },
    merge::cache_buf::CacheBuf,
    registry::{GLOBAL_CACHE, get_cache_file_path_from_streaming_id, redaction_changed},
};

pub(crate) struct MonitorStream {
    id: String,
    start_time: i64,
    end_time: i64,
    schema: SchemaRef,
    stream: SendableRecordBatchStream,
    root_cache_buf: Arc<Mutex<CacheBuf>>,
    done: bool,
    overwrite_cache: bool,
    remote_partial_errs: Vec<Arc<Mutex<String>>>,
}

impl MonitorStream {
    pub(crate) fn new(
        id: String,
        start_time: i64,
        end_time: i64,
        root_cache_buf: Arc<Mutex<CacheBuf>>,
        stream: SendableRecordBatchStream,
        overwrite_cache: bool,
        remote_partial_errs: Vec<Arc<Mutex<String>>>,
    ) -> Self {
        Self {
            id,
            start_time,
            end_time,
            schema: stream.schema(),
            stream,
            root_cache_buf,
            done: false,
            overwrite_cache,
            remote_partial_errs,
        }
    }

    pub fn is_complete_partition_window(&self) -> bool {
        let interval = GLOBAL_CACHE.get_cache_interval(&self.id); // minutes
        let interval_micros = interval * 60 * 1_000_000; // microseconds
        (self.end_time - self.start_time) == interval_micros
    }

    pub fn append_to_cache_buf(&mut self, record_batch: Arc<RecordBatch>) {
        self.root_cache_buf.lock().append_data(record_batch);
    }

    pub fn check_and_add_partition(&mut self) -> bool {
        self.root_cache_buf.lock().check_and_add_partition()
    }

    fn has_remote_partial_err(&self) -> bool {
        self.remote_partial_errs
            .iter()
            .any(|err| !err.lock().is_empty())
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
                self.append_to_cache_buf(Arc::new(record_batch.clone()));
                Some(Ok(record_batch))
            }
            None => {
                self.done = true;

                let partition_done = self.check_and_add_partition();
                // A failed remote node ends its stream cleanly; keep its window query-local (_tmp)
                // so later windows of this query still add it, but no other query reuses it.
                let missing_remote_data = partition_done && self.has_remote_partial_err();
                if missing_remote_data {
                    log::warn!(
                        "[streaming_id: {}] a remote node returned a partial error, caching the window as a temporary file",
                        self.id
                    );
                }
                let streaming_done = partition_done
                    && GLOBAL_CACHE
                        .id_cache
                        .check_time(&self.id, self.start_time, self.end_time);

                let file_path = get_cache_file_path_from_streaming_id(&self.id)?;
                let file_name = generate_aggregation_cache_file_name(
                    &self.id,
                    self.start_time,
                    self.end_time,
                    self.is_complete_partition_window() && !missing_remote_data,
                );

                // Start - Cache record batches to disk
                let state_changed = partition_done && redaction_changed(&self.id);
                if state_changed {
                    log::warn!(
                        "[streaming_id: {}] skipping the cache write: the redaction state changed during the search",
                        self.id
                    );
                }
                if partition_done
                    && !state_changed
                    && (!streaming_done || self.is_complete_partition_window())
                {
                    let result_vec = self.root_cache_buf.lock().get_final_result(&self.id)?;

                    let file_path = get_cache_file_path(&file_path, &file_name);
                    let request = RecordBatchCacheRequest {
                        streaming_id: self.id.clone(),
                        file_path: file_path.clone(),
                        schema: self.schema.clone(),
                        records: result_vec.into_iter().map(Arc::new).collect(),
                        overwrite_cache: self.overwrite_cache,
                    };

                    let start = std::time::Instant::now();
                    match cache_record_batches_to_disk(request) {
                        Ok(()) => {
                            // add to cache list
                            GLOBAL_CACHE.insert(self.id.clone(), file_path);
                        }
                        Err(e) => {
                            log::error!(
                                "[streaming_id: {}] Error caching streaming aggs record batchesto disk file: {file_path}, error: {e:?}",
                                self.id,
                            );
                        }
                    }
                    log::info!(
                        "[streaming_id: {}] cache_record_batches_to_disk time: {} ms",
                        self.id,
                        start.elapsed().as_millis()
                    );
                }
                // End - Cache record batches to disk

                None
            }
            Some(Err(e)) => {
                // A failed partition must never complete or publish a partial cache entry.
                self.done = true;
                log::error!("[streaming_id: {}] Error in MonitorStream: {e}", self.id);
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

    use arrow::datatypes::{DataType, Field, Schema};
    use datafusion::{
        error::DataFusionError,
        execution::SendableRecordBatchStream,
        physical_expr::expressions::col,
        physical_plan::{
            aggregates::{AggregateExec, AggregateMode, PhysicalGroupBy},
            empty::EmptyExec,
            memory::MemoryStream,
            stream::RecordBatchStreamAdapter,
        },
    };
    use tokio::sync::mpsc;

    use super::*;
    use crate::datafusion::physical_plan::streaming_aggs_exec::{
        merge::cache_buf::CacheStream, registry::init_cache,
    };

    // DataFusion rejects an AggregateExec with neither grouping nor aggregates.
    fn group_by_col1(schema: &Schema) -> PhysicalGroupBy {
        let col1 = col("col1", schema).unwrap();
        PhysicalGroupBy::new_single(vec![(col1, "col1".to_string())])
    }

    #[test]
    fn test_monitor_stream_new() {
        let schema = Arc::new(Schema::new(vec![Field::new(
            "col1",
            DataType::Int64,
            false,
        )]));

        // Create a dummy stream
        let batches = vec![];
        let memory_stream = MemoryStream::try_new(batches, schema.clone(), None).unwrap();
        let input_stream: SendableRecordBatchStream = Box::pin(memory_stream);

        let (_tx, _rx): (
            tokio::sync::mpsc::Sender<()>,
            tokio::sync::mpsc::Receiver<()>,
        ) = mpsc::channel(1);

        // Create a dummy cache buffer for MonitorStream
        let cache_buf = Arc::new(parking_lot::Mutex::new(CacheBuf {
            total_partition_num: 1,
            cached_partition_num: 0,
            cached_buf: CacheStream::new(
                false,
                1,
                Arc::new(
                    AggregateExec::try_new(
                        AggregateMode::Partial,
                        group_by_col1(&schema),
                        vec![],
                        vec![],
                        Arc::new(EmptyExec::new(schema.clone())),
                        schema.clone(),
                    )
                    .unwrap(),
                ),
            ),
        }));

        // Test MonitorStream::new
        let monitor_stream = MonitorStream::new(
            "test_monitor".to_string(),
            1000,
            2000,
            cache_buf,
            input_stream,
            false,
            vec![],
        );

        // Verify initial state
        assert_eq!(monitor_stream.id, "test_monitor");
        assert_eq!(monitor_stream.start_time, 1000);
        assert_eq!(monitor_stream.end_time, 2000);
    }

    #[tokio::test]
    async fn test_failed_partition_does_not_complete_cache() {
        let schema = Arc::new(Schema::empty());
        let agg_schema = Arc::new(Schema::new(vec![Field::new(
            "col1",
            DataType::Int64,
            false,
        )]));
        let aggregate = Arc::new(
            AggregateExec::try_new(
                AggregateMode::Partial,
                group_by_col1(&agg_schema),
                vec![],
                vec![],
                Arc::new(EmptyExec::new(agg_schema.clone())),
                agg_schema.clone(),
            )
            .unwrap(),
        );
        let cache = Arc::new(Mutex::new(CacheBuf {
            total_partition_num: 1,
            cached_partition_num: 0,
            cached_buf: CacheStream::new(false, 1, aggregate),
        }));
        let input = Box::pin(RecordBatchStreamAdapter::new(
            schema.clone(),
            futures::stream::iter([Err(DataFusionError::Execution(
                "failed input partition".to_string(),
            ))]),
        ));
        let mut stream = MonitorStream::new(
            "failed-partition".to_string(),
            0,
            1,
            cache.clone(),
            input,
            false,
            vec![],
        );
        assert!(stream.next().await.unwrap().is_err());
        assert!(stream.next().await.is_none());
        assert_eq!(cache.lock().cached_partition_num, 0);
    }

    #[tokio::test]
    async fn test_remote_partial_err_keeps_window_query_local() {
        async fn run(label: &str, partial_err: &str) -> (String, String, String) {
            let schema = Arc::new(Schema::empty());
            let agg_schema = Arc::new(Schema::new(vec![Field::new(
                "col1",
                DataType::Int64,
                false,
            )]));
            let aggregate = Arc::new(
                AggregateExec::try_new(
                    AggregateMode::Partial,
                    group_by_col1(&agg_schema),
                    vec![],
                    vec![],
                    Arc::new(EmptyExec::new(agg_schema.clone())),
                    agg_schema.clone(),
                )
                .unwrap(),
            );
            let cache = Arc::new(Mutex::new(CacheBuf {
                total_partition_num: 1,
                cached_partition_num: 0,
                cached_buf: CacheStream::new(false, 1, aggregate),
            }));
            let id = format!("monitor_{label}_{}", config::ider::generate());
            let (start, end) = (0, 60_000_000);
            let dir = format!("org_t/logs/{id}/1");
            init_cache(&id, start, end, &dir, 1);
            let path = |complete| {
                let name = generate_aggregation_cache_file_name(&id, start, end, complete);
                infra::cache::file_data::disk::get_file_path(&get_cache_file_path(&dir, &name))
                    .unwrap()
            };
            let (complete, tmp) = (path(true), path(false));
            let input = Box::pin(MemoryStream::try_new(vec![], schema, None).unwrap());
            let errs = vec![Arc::new(Mutex::new(partial_err.to_string()))];
            let mut stream = MonitorStream::new(id.clone(), start, end, cache, input, false, errs);
            assert!(stream.next().await.is_none());
            (id, complete, tmp)
        }
        let exists = |p: &str| std::path::Path::new(p).exists();

        let (id, complete, tmp) = run("remote_ok", "").await;
        assert!(exists(&complete) && !exists(&tmp));
        GLOBAL_CACHE.remove(&id);
        let _ = std::fs::remove_file(&complete);

        let (id, complete, tmp) = run("remote_err", "node down").await;
        assert!(!exists(&complete) && exists(&tmp));
        assert_eq!(GLOBAL_CACHE.get(&id).unwrap().len(), 1);
        GLOBAL_CACHE.remove(&id);
        assert!(!exists(&tmp));
    }
}
