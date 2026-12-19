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

//! The enterprise run's reads and writes, which need search, the writer and the saved objects.

use std::sync::{
    Arc, LazyLock,
    atomic::{AtomicU64, Ordering},
};

use config::{
    META_ORG_ID,
    memory::{MemoryConsumer, memory_budget},
    meta::{
        search::SearchEventType,
        self_reporting::usage::USAGE_STREAM,
        stream::{PartitionTimeLevel, StreamType},
        telemetry_advisor::{ANALYSED_STREAM_TYPES, SELF_SEARCH_FILTER, is_product_owned_stream},
    },
};
use datafusion::parquet::file::metadata::ParquetMetaData;
use o2_enterprise::enterprise::telemetry_advisor::{
    AdvisorPort, BoundField, BuiltinScanner, HistoryChunk, HistoryRow, Inventory, PatternSpec,
    RowWindow, SampledRows, SavedObject, SavedQuery, SpanMix, StoredFile, StreamEntry,
};
use serde_json::Value;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use super::{sample_io, sensitive_patterns::sensitive_patterns};
use crate::{
    ingestion::feature_writer::{self, GrpcTransport, WriterToken},
    metrics::usage::{SavedObjectQuery, org_object_queries},
    self_reporting::search::get_usage_as,
};

/// A chunk keeps this many distinct texts; the searches past it are counted, not parsed.
const HISTORY_TEXTS_PER_CHUNK: usize = 10_000;
/// Bounds one span-mix aggregation so a single huge trace stream cannot stall a run.
const SPAN_MIX_QUERY_TIMEOUT_SECS: i64 = 60;

/// Sampled rows held on this node, in bytes, bounded by the consumer's quota.
static SAMPLE_MEMORY: LazyLock<(Arc<Semaphore>, usize)> = LazyLock::new(|| {
    let quota = memory_budget().quota(MemoryConsumer::TelemetryAdvisorSample);
    (Arc::new(Semaphore::new(quota)), quota)
});

/// Half of the sample memory at most holds texts kept for mining, so a window always finds room.
static TEXT_MEMORY: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(SAMPLE_MEMORY.1 / 2)));

/// Fixed content shared by every org; compiling it takes seconds, so it happens once.
static BUILTIN_SCANNER: LazyLock<Arc<BuiltinScanner>> = LazyLock::new(|| {
    let specs = sensitive_patterns()
        .iter()
        .map(|p| PatternSpec {
            id: String::new(),
            name: p.name.clone(),
            regex: p.regex.clone(),
        })
        .collect();
    Arc::new(BuiltinScanner::build(specs))
});

pub struct CoreAdvisorPort {
    token: WriterToken,
}

impl CoreAdvisorPort {
    pub fn new(token: WriterToken) -> Self {
        Self { token }
    }
}

#[async_trait::async_trait]
impl AdvisorPort for CoreAdvisorPort {
    async fn streams(&self, org: &str) -> Result<Vec<StreamEntry>, anyhow::Error> {
        let mut entries = Vec::new();
        // Before the first load every stream looks empty; failing them keeps their last rows.
        let stats_loaded = infra::cache::stats::is_loaded();
        for stream_type in ANALYSED_STREAM_TYPES {
            let mut names = crate::db::schema::list_streams_from_cache(org, stream_type).await;
            names.sort_unstable();
            for name in names {
                if is_product_owned_stream(org, &name) {
                    continue;
                }
                let inventory = if stats_loaded {
                    inventory(org, &name, stream_type)
                        .await
                        .map_err(|e| e.to_string())
                } else {
                    Err("stream stats are not loaded yet on this node".to_string())
                };
                entries.push(StreamEntry {
                    stream_type,
                    name,
                    inventory,
                });
            }
        }
        Ok(entries)
    }

    async fn history_floor(&self) -> Result<Option<i64>, anyhow::Error> {
        let stats =
            infra::cache::stats::get_stream_stats(META_ORG_ID, USAGE_STREAM, StreamType::Logs);
        Ok((stats.doc_time_min > 0).then_some(stats.doc_time_min))
    }

    async fn read_history(
        &self,
        org: &str,
        start: i64,
        end: i64,
    ) -> Result<HistoryChunk, anyhow::Error> {
        let usage = infra::schema::get_cache(META_ORG_ID, USAGE_STREAM, StreamType::Logs).await?;
        // A usage stream no typed search has reached has no column to filter on, nor Advisor rows.
        let own = if usage.contains_field("search_type") {
            format!(" AND {SELF_SEARCH_FILTER}")
        } else {
            String::new()
        };
        let searches = format!(
            "FROM \"{USAGE_STREAM}\" WHERE org_id = '{}' AND event = 'Search'{own}",
            org.replace('\'', "''")
        );
        let texts = format!(
            "SELECT request_body AS text, stream_type, stream_name, COUNT(*) AS queries {searches} GROUP BY request_body, stream_type, stream_name ORDER BY queries DESC LIMIT {HISTORY_TEXTS_PER_CHUNK}"
        );
        let advisor = SearchEventType::TelemetryAdvisor;
        let rows = get_usage_as(texts, start, end, true, advisor).await?;
        let total = get_usage_as(
            format!("SELECT COUNT(*) AS total {searches}"),
            start,
            end,
            true,
            advisor,
        )
        .await?
        .first()
        .and_then(|row| row["total"].as_u64())
        .unwrap_or(0);
        Ok(HistoryChunk {
            rows: rows.iter().filter_map(history_row).collect(),
            total,
        })
    }

    async fn saved_objects(&self, org: &str) -> Result<Vec<SavedObject>, anyhow::Error> {
        Ok(org_object_queries(org)
            .await?
            .into_iter()
            .map(|object| SavedObject {
                kind: object.kind,
                id: object.id,
                name: object.name,
                folder_id: object.folder_id,
                queries: object.queries.into_iter().map(saved_query).collect(),
            })
            .collect())
    }

    async fn read_rows(
        &self,
        org: &str,
        stream: &'static str,
        sql: String,
        columns: &[&str],
        start: i64,
        end: i64,
    ) -> Result<Vec<Value>, anyhow::Error> {
        super::read_rows(org, stream, sql, columns, start, end).await
    }

    async fn trace_span_mix(
        &self,
        org: &str,
        stream: &str,
        start: i64,
        end: i64,
    ) -> Result<Option<SpanMix>, anyhow::Error> {
        let quoted = config::utils::sql::quote_identifier(stream);
        let sql = format!(
            "SELECT COUNT(*) AS total_spans, COUNT(\"gen_ai_operation_name\") AS genai_spans FROM {quoted}"
        );
        let rows = super::read_stream_rows(
            org,
            (StreamType::Traces, stream),
            sql,
            &["gen_ai_operation_name"],
            (start, end),
            Some(SPAN_MIX_QUERY_TIMEOUT_SECS),
        )
        .await?;
        rows.first().map(span_mix_row).transpose()
    }

    async fn write(
        &self,
        _org: &str,
        stream: &'static str,
        rows: Vec<Value>,
    ) -> Result<(), anyhow::Error> {
        if rows.is_empty() {
            return Ok(());
        }
        let data = serde_json::to_vec(&rows)?;
        feature_writer::write(&GrpcTransport, &self.token, stream, data).await?;
        Ok(())
    }

    async fn set_history(&self, org: &str, from: i64, to: i64) -> Result<(), anyhow::Error> {
        let conn = infra::db::get_orm_client_rw().await;
        infra::table::advisor_configs::set_history(conn, org, from, to).await?;
        Ok(())
    }

    async fn files(
        &self,
        org: &str,
        stream_type: StreamType,
        stream: &str,
        start: i64,
        end: i64,
    ) -> Result<Vec<StoredFile>, anyhow::Error> {
        let trace_id = config::ider::generate_trace_id();
        let files = search_service::file_list::query(
            &trace_id,
            org,
            stream_type,
            stream,
            PartitionTimeLevel::Unset,
            start,
            end,
        )
        .await?;
        Ok(files
            .into_iter()
            .filter(|file| !file.deleted)
            .map(|file| StoredFile {
                account: file.account,
                key: file.key,
                min_ts: file.meta.min_ts,
                size: u64::try_from(file.meta.compressed_size).unwrap_or(0),
            })
            .collect())
    }

    async fn read_footer(
        &self,
        file: &StoredFile,
    ) -> Result<(Arc<ParquetMetaData>, u64), anyhow::Error> {
        // The file list's size is not trusted to locate the footer; the object's own size is.
        let size = infra::storage::head(&file.account, &file.key).await?.size;
        let mut reader = sample_io::StoredFile {
            size,
            ..stored(file)
        };
        let metadata = sample_io::read_footer(&mut reader).await?;
        Ok((metadata, reader.fetched.load(Ordering::Relaxed)))
    }

    async fn read_window(
        &self,
        file: &StoredFile,
        metadata: Arc<ParquetMetaData>,
        window: RowWindow,
    ) -> Result<SampledRows, anyhow::Error> {
        let cost = sample_io::window_cost(&metadata, window.row_group, window.offset, window.len);
        let reservation = reserve_sample_memory(cost.memory_bytes).await?;
        let reader = stored(file);
        let fetched = reader.fetched.clone();
        let batch = sample_io::read_window(
            reader,
            metadata,
            window.row_group,
            window.offset,
            window.len,
        )
        .await?;
        Ok(SampledRows {
            batch,
            bytes_read: fetched.load(Ordering::Relaxed),
            reservation: Some(reservation),
        })
    }

    async fn patterns(&self, org: &str) -> Result<Vec<PatternSpec>, anyhow::Error> {
        let own = infra::table::re_pattern::list_by_org(org).await?;
        Ok(own
            .into_iter()
            .map(|p| PatternSpec {
                id: p.id,
                name: p.name,
                regex: p.pattern,
            })
            .collect())
    }

    async fn builtin_scanner(&self) -> Result<Arc<BuiltinScanner>, anyhow::Error> {
        // The first caller compiles; the others wait off the async workers too.
        Ok(tokio::task::spawn_blocking(|| BUILTIN_SCANNER.clone()).await?)
    }

    async fn bound_fields(&self, org: &str) -> Result<Vec<BoundField>, anyhow::Error> {
        let rows = infra::table::re_pattern_stream_map::list_by_org(org).await?;
        Ok(rows
            .into_iter()
            .map(|row| BoundField {
                stream_type: row.stream_type,
                stream: row.stream,
                field: row.field,
            })
            .collect())
    }

    fn try_hold(&self, bytes: u64) -> Option<Vec<OwnedSemaphorePermit>> {
        let permits = u32::try_from(bytes).ok()?;
        if permits == 0 {
            return Some(Vec::new());
        }
        let share = TEXT_MEMORY.clone().try_acquire_many_owned(permits).ok()?;
        let memory = SAMPLE_MEMORY
            .0
            .clone()
            .try_acquire_many_owned(permits)
            .ok()?;
        Some(vec![share, memory])
    }
}

/// Bytes of sampled rows this node holds now, for the memory budget's gauge.
pub fn sample_bytes_held() -> usize {
    let (semaphore, quota) = &*SAMPLE_MEMORY;
    quota.saturating_sub(semaphore.available_permits())
}

/// Waits for room in the node's sample memory.
async fn reserve_sample_memory(bytes: u64) -> Result<OwnedSemaphorePermit, anyhow::Error> {
    let (semaphore, quota) = &*SAMPLE_MEMORY;
    let permits = sample_permits(bytes, *quota)?;
    Ok(semaphore.clone().acquire_many_owned(permits).await?)
}

/// A window over half the quota is refused: texts kept for mining may hold the other half.
fn sample_permits(bytes: u64, quota: usize) -> Result<u32, anyhow::Error> {
    if quota == 0 {
        anyhow::bail!(
            "sampling is off on this node: O2_TELEMETRY_ADVISOR_ENABLED is off or ZO_MEMORY_RATIO_TELEMETRY_ADVISOR_SAMPLE is 0"
        );
    }
    let bytes = usize::try_from(bytes).unwrap_or(usize::MAX);
    if bytes > quota / 2 {
        anyhow::bail!(
            "a window of {bytes} bytes exceeds half of this node's sample memory of {quota}"
        );
    }
    Ok(u32::try_from(bytes.max(1)).unwrap_or(u32::MAX))
}

fn stored(file: &StoredFile) -> sample_io::StoredFile {
    sample_io::StoredFile {
        source: sample_io::ObjectStore {
            account: file.account.clone(),
            key: file.key.clone(),
        },
        size: file.size,
        fetched: Arc::new(AtomicU64::new(0)),
    }
}

async fn inventory(
    org: &str,
    name: &str,
    stream_type: StreamType,
) -> Result<Inventory, anyhow::Error> {
    let schema = infra::schema::get_cache(org, name, stream_type).await?;
    let settings = infra::schema::get_settings(org, name, stream_type)
        .await
        .map(|settings| (*settings).clone())
        .unwrap_or_default();
    Ok(Inventory {
        stats: infra::cache::stats::get_stream_stats(org, name, stream_type),
        settings,
        fields: schema
            .schema()
            .fields()
            .iter()
            .map(|field| field.name().to_string())
            .collect(),
    })
}

fn span_mix_row(row: &Value) -> Result<SpanMix, anyhow::Error> {
    let total_spans = row
        .get("total_spans")
        .and_then(Value::as_u64)
        .ok_or_else(|| anyhow::anyhow!("missing or invalid total_spans in span mix row"))?;
    let genai_spans = row
        .get("genai_spans")
        .and_then(Value::as_u64)
        .ok_or_else(|| anyhow::anyhow!("missing or invalid genai_spans in span mix row"))?;
    Ok(SpanMix {
        total_spans,
        genai_spans,
    })
}

fn history_row(row: &Value) -> Option<HistoryRow> {
    Some(HistoryRow {
        text: row["text"].as_str()?.to_string(),
        stream_type: StreamType::from(row["stream_type"].as_str().unwrap_or_default()),
        stream_names: row["stream_name"].as_str().unwrap_or_default().to_string(),
        queries: row["queries"].as_u64()?,
    })
}

fn saved_query(query: SavedObjectQuery) -> SavedQuery {
    match query {
        SavedObjectQuery::Sql { sql, default_type } => SavedQuery::Sql {
            sql,
            default_type: StreamType::from(default_type.as_str()),
        },
        SavedObjectQuery::PromQl(text) => SavedQuery::PromQl(text),
        SavedObjectQuery::Stream {
            stream_type,
            stream,
            fields,
        } => SavedQuery::Stream {
            stream_type: StreamType::from(stream_type.as_str()),
            stream,
            fields,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_larger_than_half_the_sample_memory_is_refused_not_overrun() {
        assert_eq!(sample_permits(0, 100).unwrap(), 1);
        assert_eq!(sample_permits(50, 100).unwrap(), 50);
        assert!(sample_permits(51, 100).is_err());
        assert!(sample_permits(1, 0).is_err());
    }

    #[test]
    fn malformed_span_mix_rows_return_error() {
        let valid = serde_json::json!({ "total_spans": 2_000_000, "genai_spans": 200_000 });
        assert_eq!(
            span_mix_row(&valid).unwrap(),
            SpanMix {
                total_spans: 2_000_000,
                genai_spans: 200_000,
            }
        );
        for bad in [
            serde_json::json!({ "total_spans": 2_000_000 }),
            serde_json::json!({ "genai_spans": 200_000 }),
            serde_json::json!({ "total_spans": "2000000", "genai_spans": 200_000 }),
            serde_json::json!({ "total_spans": 2_000_000, "genai_spans": null }),
            serde_json::json!({ "total_spans": -1, "genai_spans": 0 }),
        ] {
            assert!(span_mix_row(&bad).is_err(), "{bad}");
        }
    }
}
