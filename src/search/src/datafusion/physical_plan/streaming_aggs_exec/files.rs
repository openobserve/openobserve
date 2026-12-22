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

use std::{
    io::Cursor,
    path::Path,
    sync::{Arc, LazyLock},
};

use arrow::{
    array::{ArrayRef, RecordBatch, RecordBatchOptions},
    compute::cast,
    datatypes::{DataType, Field, SchemaRef},
    error::ArrowError,
    ipc::{reader::FileReader as ArrowFileReader, writer::FileWriter as ArrowFileWriter},
};
use config::utils::record_batch_ext::RecordBatchExt;
use flight::encoder::ChunkCoalescer;
use hashbrown::HashMap;
use infra::cache::file_data::disk;
use tokio::sync::mpsc;

pub const STREAMING_AGGS_CACHE_DIR: &str = "aggregations";

static CACHE_QUEUE: LazyLock<mpsc::UnboundedSender<(String, String)>> = LazyLock::new(|| {
    let (sender, mut receiver) = mpsc::unbounded_channel::<(String, String)>();

    tokio::spawn(async move {
        while let Some((streaming_id, file_key)) = receiver.recv().await {
            log::debug!("[streaming_id: {streaming_id}] Received cache request");
            if let Err(e) = load_record_batches_file_to_disk_cache(&streaming_id, &file_key).await {
                log::error!(
                    "[streaming_id: {streaming_id}] Failed to load record batches file to disk cache: {e:?}"
                );
            }
        }
    });

    sender
});

async fn load_record_batches_file_to_disk_cache(
    streaming_id: &str,
    file_key: &str,
) -> Result<(), std::io::Error> {
    let Some(file_path) = disk::get_file_path(file_key) else {
        return Ok(());
    };
    let Some(file_meta) = config::utils::file::get_file_meta(&file_path).ok() else {
        return Ok(());
    };
    let file_size = file_meta.len();
    if file_size == 0 {
        return Ok(());
    }

    log::debug!(
        "load_record_batches_file_to_disk_cache: streaming_id: {streaming_id}, file_key: {file_key}, file_size: {file_size}"
    );

    disk::set_size(file_key, file_size as usize)
        .await
        .map_err(|e| std::io::Error::other(format!("Failed to set size to disk cache: {e}")))?;

    Ok(())
}

/// Writes a window's states to `file_key` and registers the file with the disk cache.
pub fn cache_record_batches_to_disk(
    streaming_id: &str,
    file_key: &str,
    schema: SchemaRef,
    records: Vec<Arc<RecordBatch>>,
    overwrite_cache: bool,
) -> Result<(), std::io::Error> {
    let start = std::time::Instant::now();
    let Some(file_path) = disk::get_file_path(file_key) else {
        return Err(std::io::Error::other(
            "ZO_DISK_CACHE_ENABLED is not enabled",
        ));
    };
    let file_meta = config::utils::file::get_file_meta(&file_path).ok();
    let file_exists = file_meta.is_some() && file_meta.unwrap().is_file();
    if file_exists && !overwrite_cache {
        log::warn!(
            "[streaming_id: {streaming_id}] file_exists: {file_exists}, Skipping cache to disk because the data for the time range is already cached",
        );
        return Ok(());
    }

    if file_exists && overwrite_cache {
        log::info!(
            "[streaming_id: {streaming_id}] file_exists: {file_exists}, overwrite_cache: {overwrite_cache}, Overwriting existing cache file",
        );
    }

    let batches_num = records.len();
    let rows_num = records.iter().map(|r| r.num_rows()).sum::<usize>();
    let data = match serialize_record_batches(schema, records) {
        Ok(data) => data,
        Err(e) => {
            log::error!("[streaming_id: {streaming_id}] Failed to serialize record batches: {e:?}",);
            return Err(std::io::Error::other("Serialization failed"));
        }
    };

    std::fs::create_dir_all(Path::new(&file_path).parent().unwrap())?;
    match config::utils::file::put_file_contents(&file_path, &data) {
        Ok(_) => {
            log::info!(
                "cache_record_batches_to_disk: streaming_id: {streaming_id}, file_path: {file_path}, batches: {batches_num}, rows: {rows_num}, write to file took: {} ms",
                start.elapsed().as_millis()
            );

            // Registering the size is async, so a background task does it.
            if let Err(e) = CACHE_QUEUE.send((streaming_id.to_string(), file_key.to_string())) {
                log::error!(
                    "[streaming_id: {streaming_id}] Failed to queue cache file to disk: {file_path}, error: {e:?}",
                );
            }

            Ok(())
        }
        Err(e) => {
            log::error!("Error caching results to disk: {e:?}");
            Err(std::io::Error::other(format!(
                "[streaming_id: {streaming_id}] Error caching results to disk: file_path={file_path}"
            )))
        }
    }
}

fn serialize_record_batches(
    schema: SchemaRef,
    batches: Vec<Arc<RecordBatch>>,
) -> std::io::Result<Vec<u8>> {
    let mut buffer = Cursor::new(Vec::new());
    let mut writer =
        ArrowFileWriter::try_new(&mut buffer, &schema).map_err(std::io::Error::other)?;

    // Coalescing also compacts string views that point into large shared buffers (#8280).
    let mut coalescer = ChunkCoalescer::new();
    for batch in batches {
        for chunk in coalescer
            .push_batch(Arc::unwrap_or_clone(batch))
            .map_err(std::io::Error::other)?
        {
            writer.write(&chunk).map_err(std::io::Error::other)?;
        }
    }
    for chunk in coalescer.finish().map_err(std::io::Error::other)? {
        writer.write(&chunk).map_err(std::io::Error::other)?;
    }

    writer.finish().map_err(std::io::Error::other)?;
    Ok(buffer.into_inner())
}

pub fn get_record_batches(
    streaming_id: &str,
    file_path: &str,
    schema: SchemaRef,
) -> std::io::Result<Vec<RecordBatch>> {
    let start = std::time::Instant::now();
    let file_path = disk::get_file_path(file_path).ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("File not found: {file_path}"),
        )
    })?;
    let data = config::utils::file::get_file_contents(&file_path, None).map_err(|e| {
        log::error!("Error getting file contents: {e}, file_path: {file_path}");
        e
    })?;
    let reader = ArrowFileReader::try_new(Cursor::new(data), None).map_err(|e| {
        log::error!("Error creating arrow reader: {e}, file_path: {file_path}");
        std::io::Error::other(format!("Arrow error: {e}"))
    })?;
    let schema_field_map = schema
        .fields()
        .iter()
        .map(|f| (f.name(), f.data_type()))
        .collect::<HashMap<&String, &DataType>>();
    let mut batches = Vec::new();
    for batch in reader {
        let batch = batch.map_err(|e| std::io::Error::other(format!("Arrow error: {e}")))?;
        let new_columns = batch
            .columns()
            .iter()
            .zip(batch.schema().fields().iter())
            .map(|(column, field)| match schema_field_map.get(field.name()) {
                Some(to_type) => cast_string_encoding(column, to_type),
                None => Ok(Arc::clone(column)),
            })
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| {
                std::io::Error::other(format!("cached file does not match the schema: {e}"))
            })?;
        let options = RecordBatchOptions::new().with_row_count(Some(batch.num_rows()));
        let batch = RecordBatch::try_new_with_options(schema.clone(), new_columns, &options)
            .map_err(|e| {
                std::io::Error::other(format!("cached file does not match the schema: {e}"))
            })?;

        batches.push(batch);
    }

    log::debug!(
        "get_record_batches: streaming_id: {streaming_id}, file_path: {file_path}, batches: {}, rows: {}, arrow_size: {}, took: {} ms",
        batches.len(),
        batches.iter().map(|r| r.num_rows()).sum::<usize>(),
        batches.iter().map(|r| r.size()).sum::<usize>(),
        start.elapsed().as_millis()
    );

    Ok(batches)
}

/// Casts a cached column that differs from the plan only in string encoding, at any depth;
/// any other difference is left for the schema check to reject.
fn cast_string_encoding(column: &ArrayRef, to_type: &DataType) -> Result<ArrayRef, ArrowError> {
    if column.data_type() != to_type && same_but_string_encoding(column.data_type(), to_type) {
        cast(column, to_type)
    } else {
        Ok(Arc::clone(column))
    }
}

fn same_but_string_encoding(from: &DataType, to: &DataType) -> bool {
    match (from, to) {
        (
            DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View,
            DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View,
        ) => true,
        (DataType::List(from), DataType::List(to))
        | (DataType::LargeList(from), DataType::LargeList(to)) => same_field(from, to),
        (DataType::Struct(from), DataType::Struct(to)) => {
            from.len() == to.len() && from.iter().zip(to.iter()).all(|(f, t)| same_field(f, t))
        }
        _ => from == to,
    }
}

fn same_field(from: &Field, to: &Field) -> bool {
    from.name() == to.name()
        && from.is_nullable() == to.is_nullable()
        && from.metadata() == to.metadata()
        && same_but_string_encoding(from.data_type(), to.data_type())
}

pub fn create_aggregation_cache_file_path(
    org_id: &str,
    stream_type: &str,
    stream_name: &str,
    hashed_query: u64,
) -> String {
    if org_id.is_empty() || stream_type.is_empty() || stream_name.is_empty() {
        return "".to_string();
    }
    format!("{org_id}/{stream_type}/{stream_name}/{hashed_query}")
}

/// A query-local window carries the search id, so discovery skips it and no other search
/// overwrites it.
pub fn generate_aggregation_cache_file_name(
    id: &str,
    start_time: i64,
    end_time: i64,
    persistent: bool,
) -> String {
    if persistent {
        format!("{start_time}_{end_time}.arrow")
    } else {
        format!("{start_time}_{end_time}_{id}_tmp.arrow")
    }
}

pub fn get_cache_file_path(file_path: &str, file_name: &str) -> String {
    format!("{STREAMING_AGGS_CACHE_DIR}/{file_path}/{file_name}")
}

/// Deletes a search's query-local windows once the search ends; no other search reads them.
pub fn remove_query_local_files(files: &[String]) {
    for file in files {
        let Some(file_path) = disk::get_file_path(file) else {
            continue;
        };
        if let Err(e) = std::fs::remove_file(&file_path)
            && e.kind() != std::io::ErrorKind::NotFound
        {
            log::error!("Error removing query-local aggregation file {file_path}: {e}");
        }
    }
}

/// `redaction_digest` changes with the search-time patterns, since cached results are redacted.
pub fn get_aggregation_cache_key(
    sql: &str,
    regions: &[String],
    clusters: &[String],
    histogram_interval: Option<i64>,
    histogram_offset: i64,
    redaction_digest: Option<&str>,
) -> u64 {
    // Bump whenever cached partial states can change shape or values, e.g. on a DataFusion upgrade:
    // files are read back by column position and nothing else tells an older one apart.
    let mut hash_body = vec!["aggregation-v4".to_string(), sql.to_string()];
    // `histogram(_timestamp)` buckets by the time range, so equal SQL can hold different buckets.
    if let Some(interval) = histogram_interval {
        hash_body.push(format!("histogram_interval={interval}"));
    }
    // A request timezone shifts buckets without changing the SQL; UTC keys predate the offset.
    if histogram_offset != 0 {
        hash_body.push(format!("histogram_offset={histogram_offset}"));
    }
    hash_body.extend(regions.iter().cloned());
    hash_body.extend(clusters.iter().cloned());
    if let Some(digest) = redaction_digest {
        hash_body.push(digest.to_string());
    }
    config::utils::hash::sum64(&hash_body.join(","))
}

#[cfg(test)]
mod tests {
    use arrow::{
        array::{
            Array, BinaryArray, Float64Array, Int32Array, ListArray, StringArray, StringViewArray,
            StructArray,
        },
        buffer::OffsetBuffer,
        datatypes::{Fields, Schema},
    };

    use super::*;

    #[test]
    fn test_serialize_compacts_sparse_string_views() {
        let schema = Arc::new(Schema::new(vec![Field::new(
            "s",
            DataType::Utf8View,
            false,
        )]));
        let values = (0..10_000).map(|i| format!("a long string value number {i}"));
        let column = Arc::new(StringViewArray::from_iter_values(values)) as ArrayRef;
        let full = RecordBatch::try_new(schema.clone(), vec![column]).unwrap();
        let tiny = full.slice(0, 10);

        let full_size = serialize_record_batches(schema.clone(), vec![Arc::new(full)])
            .unwrap()
            .len();
        let data = serialize_record_batches(schema.clone(), vec![Arc::new(tiny)]).unwrap();
        assert!(data.len() * 20 < full_size, "{} vs {full_size}", data.len());

        let reader = ArrowFileReader::try_new(Cursor::new(data), None).unwrap();
        let rows = reader.map(|batch| batch.unwrap().num_rows()).sum::<usize>();
        assert_eq!(rows, 10);
    }

    #[test]
    fn timezone_aggregation_cache_key_excludes_legacy() {
        let sql = "SELECT count(*) AS cnt FROM t GROUP BY histogram(_timestamp, '1 day')";
        let utc = get_aggregation_cache_key(sql, &[], &[], None, 0, None);
        assert_eq!(utc, get_aggregation_cache_key(sql, &[], &[], None, 0, None));
        assert_ne!(
            utc,
            config::utils::hash::sum64(sql),
            "legacy key must not match"
        );
    }

    #[test]
    fn aggregation_cache_key_separates_histogram_intervals() {
        let sql =
            "SELECT histogram(_timestamp) AS ts, count(*) AS c FROM t GROUP BY ts ORDER BY c DESC";
        let minute = get_aggregation_cache_key(sql, &[], &[], Some(60), 0, None);
        assert_eq!(
            minute,
            get_aggregation_cache_key(sql, &[], &[], Some(60), 0, None)
        );
        assert_ne!(
            minute,
            get_aggregation_cache_key(sql, &[], &[], Some(30), 0, None)
        );
        assert_ne!(
            minute,
            get_aggregation_cache_key(sql, &[], &[], None, 0, None)
        );
    }

    #[test]
    fn aggregation_cache_key_separates_histogram_offsets() {
        let sql = "SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM t GROUP BY ts";
        let key = |offset| get_aggregation_cache_key(sql, &[], &[], Some(86_400), offset, None);
        let utc = key(0);
        assert_eq!(
            utc,
            config::utils::hash::sum64(
                &["aggregation-v4", sql, "histogram_interval=86400"].join(",")
            ),
            "UTC keys must not change"
        );
        assert_ne!(utc, key(-14_400_000_000));
        assert_ne!(key(-14_400_000_000), key(-18_000_000_000));
    }

    #[test]
    fn aggregation_cache_key_keeps_its_layout() {
        let regions = ["r1".to_string()];
        let clusters = ["c1".to_string(), "c2".to_string()];
        let key =
            get_aggregation_cache_key("SELECT 1", &regions, &clusters, Some(60), 5, Some("d"));
        let body = "aggregation-v4,SELECT 1,histogram_interval=60,histogram_offset=5,r1,c1,c2,d";
        assert_eq!(
            key,
            config::utils::hash::sum64(body),
            "cached keys must not change"
        );
    }

    #[test]
    fn aggregation_cache_key_separates_redaction_digests() {
        let sql = "SELECT count(*) AS c FROM t";
        let plain = get_aggregation_cache_key(sql, &[], &[], None, 0, None);
        let first = get_aggregation_cache_key(sql, &[], &[], None, 0, Some("sdr=a"));
        assert_ne!(plain, first);
        assert_ne!(
            first,
            get_aggregation_cache_key(sql, &[], &[], None, 0, Some("sdr=b"))
        );
    }

    #[test]
    fn test_get_record_batches_rejects_invalid_ipc() {
        let schema = Arc::new(Schema::new(vec![Field::new("s", DataType::Utf8, true)]));
        let binary = BinaryArray::from_iter_values([b"ok".as_slice(), &[0xff, 0xfe, 0xfd]]);
        // SAFETY: deliberately invalid UTF-8 to exercise the reader's validation
        let strings = unsafe {
            StringArray::new_unchecked(
                binary.offsets().clone(),
                binary.values().clone(),
                binary.nulls().cloned(),
            )
        };
        let batch = RecordBatch::try_new(schema.clone(), vec![Arc::new(strings)]).unwrap();
        let data = serialize_record_batches(schema.clone(), vec![Arc::new(batch)]).unwrap();
        let key = "aggregations/org_a/logs/invalid_ipc/0_1.arrow";
        let path = disk::get_file_path(key).unwrap();
        std::fs::create_dir_all(Path::new(&path).parent().unwrap()).unwrap();
        std::fs::write(&path, data).unwrap();

        let ret = get_record_batches("invalid_ipc", key, schema);

        let _ = std::fs::remove_file(&path);
        assert!(ret.is_err(), "invalid IPC file was accepted");
    }

    #[test]
    fn test_get_record_batches_rejects_older_state_layout() {
        let old = Arc::new(Schema::new(vec![Field::new("p", DataType::Float64, true)]));
        let batch = RecordBatch::try_new(
            old.clone(),
            vec![Arc::new(Float64Array::from(vec![Some(1.0)]))],
        )
        .unwrap();
        let data = serialize_record_batches(old, vec![Arc::new(batch)]).unwrap();
        let key = "aggregations/org_a/logs/older_layout/0_1.arrow";
        let path = disk::get_file_path(key).unwrap();
        std::fs::create_dir_all(Path::new(&path).parent().unwrap()).unwrap();
        std::fs::write(&path, data).unwrap();
        let new = Arc::new(Schema::new(vec![
            Field::new("p", DataType::Float64, true),
            Field::new("percentile", DataType::Float64, true),
        ]));

        let ret = get_record_batches("older_layout", key, new);

        let _ = std::fs::remove_file(&path);
        assert!(ret.is_err(), "a file with fewer state columns was accepted");
    }

    #[test]
    fn test_cast_string_encoding_converts_strings() {
        let array: ArrayRef = Arc::new(StringArray::from(vec!["hello", "world"]));
        for to_type in [DataType::Utf8View, DataType::LargeUtf8, DataType::Utf8] {
            let casted = cast_string_encoding(&array, &to_type).unwrap();
            assert_eq!(casted.data_type(), &to_type);
        }
    }

    #[test]
    fn test_cast_string_encoding_converts_nested_strings() {
        let item = |data_type| Arc::new(Field::new("item", data_type, true));
        let values = StringArray::from(vec!["x", "y"]);
        let inner = ListArray::new(
            item(DataType::Utf8),
            OffsetBuffer::new(vec![0, 1, 2].into()),
            Arc::new(values),
            None,
        );
        let outer: ArrayRef = Arc::new(ListArray::new(
            item(inner.data_type().clone()),
            OffsetBuffer::new(vec![0, 2].into()),
            Arc::new(inner),
            None,
        ));
        let to_type = DataType::List(item(DataType::List(item(DataType::LargeUtf8))));
        let casted = cast_string_encoding(&outer, &to_type).unwrap();
        assert_eq!(casted.data_type(), &to_type);

        let fields = |name_type| {
            Fields::from(vec![
                Field::new("name", name_type, false),
                Field::new("age", DataType::Int32, false),
            ])
        };
        let columns = vec![
            Arc::new(StringArray::from(vec!["Alice", "Bob"])) as ArrayRef,
            Arc::new(Int32Array::from(vec![30, 25])) as ArrayRef,
        ];
        let array: ArrayRef = Arc::new(StructArray::new(fields(DataType::Utf8), columns, None));
        let to_type = DataType::Struct(fields(DataType::Utf8View));
        let casted = cast_string_encoding(&array, &to_type).unwrap();
        assert_eq!(casted.data_type(), &to_type);
    }

    #[test]
    fn test_cast_string_encoding_keeps_other_differences() {
        let array: ArrayRef = Arc::new(Int32Array::from(vec![1, 2, 3]));
        let kept = cast_string_encoding(&array, &DataType::Float64).unwrap();
        assert_eq!(kept.data_type(), &DataType::Int32);

        // A string change next to another change must not cast the other one silently.
        let fields = |name_type, age_type| {
            DataType::Struct(Fields::from(vec![
                Field::new("name", name_type, false),
                Field::new("age", age_type, false),
            ]))
        };
        assert!(!same_but_string_encoding(
            &fields(DataType::Utf8, DataType::Int32),
            &fields(DataType::Utf8View, DataType::Int64),
        ));
        let renamed = DataType::Struct(Fields::from(vec![
            Field::new("nick", DataType::Utf8View, false),
            Field::new("age", DataType::Int32, false),
        ]));
        assert!(!same_but_string_encoding(
            &fields(DataType::Utf8, DataType::Int32),
            &renamed
        ));

        let list = |field: Field| DataType::List(Arc::new(field));
        let item = Field::new("item", DataType::Int32, false);
        assert!(!same_but_string_encoding(
            &list(item.clone()),
            &list(item.clone().with_name("renamed"))
        ));
        assert!(!same_but_string_encoding(
            &list(item.clone()),
            &list(item.clone().with_nullable(true))
        ));
        let tagged = item.with_metadata([("k", "v")]);
        assert!(!same_but_string_encoding(
            &fields(DataType::Utf8, DataType::Int32),
            &DataType::Struct(Fields::from(vec![
                Field::new("name", DataType::Utf8View, false),
                tagged.with_name("age"),
            ]))
        ));
    }
}
