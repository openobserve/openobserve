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
    array::{Array, ArrayRef, AsArray, RecordBatch, RecordBatchOptions, StringViewBuilder},
    compute::cast,
    datatypes::{DataType, Field, SchemaRef},
    ipc::{reader::FileReader as ArrowFileReader, writer::FileWriter as ArrowFileWriter},
};
use config::{
    meta::search::SearchPartitionRequest,
    utils::{
        record_batch_ext::RecordBatchExt,
        time::{now_micros, second_micros},
    },
};
use hashbrown::HashMap;
use infra::cache::file_data::disk;
use tokio::sync::mpsc;

pub const STREAMING_AGGS_CACHE_DIR: &str = "aggregations";

#[derive(Debug)]
pub struct RecordBatchCacheRequest {
    pub streaming_id: String,
    pub file_path: String,
    pub schema: SchemaRef,
    pub records: Vec<Arc<RecordBatch>>,
    pub overwrite_cache: bool,
}

// Global queue for cache requests
static CACHE_QUEUE: LazyLock<mpsc::UnboundedSender<(String, String)>> = LazyLock::new(|| {
    let (sender, mut receiver) = mpsc::unbounded_channel::<(String, String)>();

    // Spawn background task to process cache requests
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
    // Skip caching if record batch for the time range is already cached
    let Some(file_path) = disk::get_file_path(file_key) else {
        return Ok(()); // no need to cache, it's not a valid file path
    };
    let Some(file_meta) = config::utils::file::get_file_meta(&file_path).ok() else {
        return Ok(()); // no need to cache, it's not a valid file path
    };
    let file_size = file_meta.len();
    if file_size == 0 {
        return Ok(()); // no need to cache, it's not a valid file
    }

    log::debug!(
        "load_record_batches_file_to_disk_cache: streaming_id: {streaming_id}, file_key: {file_key}, file_size: {file_size}"
    );

    // set to disk cache
    disk::set_size(file_key, file_size as usize)
        .await
        .map_err(|e| std::io::Error::other(format!("Failed to set size to disk cache: {e}")))?;

    Ok(())
}

// Main handler to write record batches to disk
pub fn cache_record_batches_to_disk(
    request: RecordBatchCacheRequest,
) -> Result<(), std::io::Error> {
    let start = std::time::Instant::now();
    let RecordBatchCacheRequest {
        streaming_id,
        file_path,
        schema,
        records,
        overwrite_cache,
    } = request;

    // Skip caching if record batch for the time range is already cached
    let file_key = file_path.clone();
    let Some(file_path) = disk::get_file_path(&file_path) else {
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
    let batches = records
        .iter()
        .map(|r| Arc::new(gc_string_view_batch(r)))
        .collect::<Vec<Arc<RecordBatch>>>();

    // Serialize the record batches into bytes
    let data = match serialize_record_batches(schema, batches) {
        Ok(data) => data,
        Err(e) => {
            log::error!("[streaming_id: {streaming_id}] Failed to serialize record batches: {e:?}",);
            return Err(std::io::Error::other("Serialization failed"));
        }
    };

    // create the directory if it doesn't exist
    std::fs::create_dir_all(Path::new(&file_path).parent().unwrap())?;
    // write the data to the file
    match config::utils::file::put_file_contents(&file_path, &data) {
        Ok(_) => {
            log::info!(
                "cache_record_batches_to_disk: streaming_id: {streaming_id}, file_path: {file_path}, batches: {batches_num}, rows: {rows_num}, write to file took: {} ms",
                start.elapsed().as_millis()
            );

            // add to cache list
            // Send to background queue (non-blocking)
            if let Err(e) = CACHE_QUEUE.send((streaming_id.clone(), file_key)) {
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

// write to arrow ipc format
fn serialize_record_batches(
    schema: SchemaRef,
    batches: Vec<Arc<RecordBatch>>,
) -> arrow::error::Result<Vec<u8>> {
    let mut buffer = Cursor::new(Vec::new());
    let mut writer = ArrowFileWriter::try_new(&mut buffer, &schema)?;

    for batch in batches {
        writer.write(&batch)?;
    }

    writer.finish()?;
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
        let new_columns: Vec<ArrayRef> = batch
            .columns()
            .iter()
            .zip(batch.schema().fields().iter())
            .map(|(c, f)| {
                let file_datatype = f.data_type();
                let need_datatype = *schema_field_map.get(f.name()).unwrap_or(&&DataType::Null);

                // Use the recursive cast function
                if let Some(casted) = cast_array_recursive(c, file_datatype, need_datatype) {
                    casted
                } else {
                    Arc::clone(c)
                }
            })
            .collect();
        let mut options = RecordBatchOptions::new();
        options = options.with_row_count(Some(batch.num_rows()));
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

/// Recursively checks if two data types need casting and performs the cast if needed.
/// This function handles:
/// - String type conversions (Utf8, LargeUtf8, Utf8View)
/// - Nested List types (recursively checks inner types)
/// - Nested Struct types (recursively checks field types)
/// - Other types (returns None if no cast needed)
///
/// # Arguments
/// * `array` - The array to potentially cast
/// * `from_type` - The source data type
/// * `to_type` - The target data type
///
/// # Returns
/// * `Some(ArrayRef)` - If casting was needed and successful
/// * `None` - If no casting is needed (types are compatible)
fn cast_array_recursive(
    array: &ArrayRef,
    from_type: &DataType,
    to_type: &DataType,
) -> Option<ArrayRef> {
    // If types are identical, no cast needed
    if from_type == to_type {
        return None;
    }

    match (from_type, to_type) {
        // Handle string type conversions
        (
            DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View,
            DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View,
        ) => {
            // Cast between string types
            cast(array, to_type).ok()
        }

        // Handle List types recursively
        (DataType::List(from_field), DataType::List(to_field)) => {
            let from_inner = from_field.data_type();
            let to_inner = to_field.data_type();

            // If inner types need casting, create a new List type with the target inner type
            if needs_recursive_cast(from_inner, to_inner) {
                // Create a new field with the target data type
                let new_field = Arc::new(Field::new(
                    to_field.name(),
                    to_inner.clone(),
                    to_field.is_nullable(),
                ));
                let new_list_type = DataType::List(new_field);
                cast(array, &new_list_type).ok()
            } else {
                None
            }
        }

        // Handle LargeList types recursively
        (DataType::LargeList(from_field), DataType::LargeList(to_field)) => {
            let from_inner = from_field.data_type();
            let to_inner = to_field.data_type();

            if needs_recursive_cast(from_inner, to_inner) {
                let new_field = Arc::new(Field::new(
                    to_field.name(),
                    to_inner.clone(),
                    to_field.is_nullable(),
                ));
                let new_list_type = DataType::LargeList(new_field);
                cast(array, &new_list_type).ok()
            } else {
                None
            }
        }

        // Handle Struct types recursively
        (DataType::Struct(from_fields), DataType::Struct(to_fields)) => {
            // Check if any field needs casting
            let needs_cast =
                from_fields
                    .iter()
                    .zip(to_fields.iter())
                    .any(|(from_field, to_field)| {
                        needs_recursive_cast(from_field.data_type(), to_field.data_type())
                    });

            if needs_cast {
                cast(array, to_type).ok()
            } else {
                None
            }
        }

        // For all other type combinations, no cast is performed
        _ => None,
    }
}

/// Helper function to check if two types need recursive casting
fn needs_recursive_cast(from_type: &DataType, to_type: &DataType) -> bool {
    if from_type == to_type {
        return false;
    }

    match (from_type, to_type) {
        // String types can be cast between each other
        (
            DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View,
            DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View,
        ) => true,

        // Recursively check List types
        (DataType::List(from_field), DataType::List(to_field)) => {
            needs_recursive_cast(from_field.data_type(), to_field.data_type())
        }

        // Recursively check LargeList types
        (DataType::LargeList(from_field), DataType::LargeList(to_field)) => {
            needs_recursive_cast(from_field.data_type(), to_field.data_type())
        }

        // Recursively check Struct types
        (DataType::Struct(from_fields), DataType::Struct(to_fields)) => {
            from_fields.len() == to_fields.len()
                && from_fields
                    .iter()
                    .zip(to_fields.iter())
                    .any(|(from_field, to_field)| {
                        needs_recursive_cast(from_field.data_type(), to_field.data_type())
                    })
        }

        _ => false,
    }
}

/// refer to: https://github.com/apache/datafusion/pull/11587
/// Heuristically compact `StringViewArray`s to reduce memory usage, if needed
///
/// Decides when to consolidate the StringView into a new buffer to reduce
/// memory usage and improve string locality for better performance.
///
/// This differs from `StringViewArray::gc` because:
/// 1. It may not compact the array depending on a heuristic.
/// 2. It uses a precise block size to reduce the number of buffers to track.
///
/// # Heuristic
///
/// If the average size of each view is larger than 32 bytes, we compact the array.
///
/// `StringViewArray` include pointers to buffer that hold the underlying data.
/// One of the great benefits of `StringViewArray` is that many operations
/// (e.g., `filter`) can be done without copying the underlying data.
///
/// However, after a while (e.g., after `FilterExec` or `HashJoinExec`) the
/// `StringViewArray` may only refer to a small portion of the buffer,
/// significantly increasing memory usage.
fn gc_string_view_batch(batch: &RecordBatch) -> RecordBatch {
    let new_columns: Vec<ArrayRef> = batch
        .columns()
        .iter()
        .map(|c| {
            // Try to re-create the `StringViewArray` to prevent holding the underlying buffer too
            // long.
            let Some(s) = c.as_string_view_opt() else {
                return Arc::clone(c);
            };

            // Fast path: if the data buffers are empty, we can return the original array
            if s.data_buffers().is_empty() {
                return Arc::clone(c);
            }

            let ideal_buffer_size: usize = s
                .views()
                .iter()
                .map(|v| {
                    let len = (*v as u32) as usize;
                    if len > 12 { len } else { 0 }
                })
                .sum();

            // We don't use get_buffer_memory_size here, because gc is for the contents of the
            // data buffers, not views and nulls.
            let actual_buffer_size = s.data_buffers().iter().map(|b| b.capacity()).sum::<usize>();

            // Re-creating the array copies data and can be time consuming.
            // We only do it if the array is sparse
            if actual_buffer_size > (ideal_buffer_size * 2) {
                // We set the block size to `ideal_buffer_size` so that the new StringViewArray only
                // has one buffer, which accelerate later concat_batches. See https://github.com/apache/arrow-rs/issues/6094 for more details.
                let mut builder = StringViewBuilder::with_capacity(s.len());
                if ideal_buffer_size > 0 {
                    builder = builder.with_fixed_block_size(ideal_buffer_size as u32);
                }

                for v in s.iter() {
                    builder.append_option(v);
                }

                let gc_string = builder.finish();

                debug_assert!(gc_string.data_buffers().len() <= 1); // buffer count can be 0 if the `ideal_buffer_size` is 0

                Arc::new(gc_string)
            } else {
                Arc::clone(c)
            }
        })
        .collect();
    let mut options = RecordBatchOptions::new();
    options = options.with_row_count(Some(batch.num_rows()));
    RecordBatch::try_new_with_options(batch.schema(), new_columns, &options)
        .expect("Failed to re-create the gc'ed record batch")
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
    // eg: /org_id/stream_type/stream_name/12345678
    // Note: interval is NOT included in the path anymore - all intervals share the same directory
    format!("{org_id}/{stream_type}/{stream_name}/{hashed_query}")
}

pub fn generate_aggregation_cache_file_name(
    id: &str,
    start_time: i64,
    end_time: i64,
    is_complete_partition_window: bool,
) -> String {
    // set cache as tmp if the time range is within the delay window
    let delay_window_micros = second_micros(config::get_config().limit.cache_delay_secs);
    let skip_cache = now_micros() - delay_window_micros;
    let can_be_cached = end_time < skip_cache;

    let is_tmp_file = if is_complete_partition_window && can_be_cached {
        "".to_string()
    } else {
        format!("_{id}_tmp")
    };
    format!("{start_time}_{end_time}{is_tmp_file}.arrow")
}

pub fn get_cache_file_path(file_path: &str, file_name: &str) -> String {
    format!("{STREAMING_AGGS_CACHE_DIR}/{file_path}/{file_name}")
}

/// `redaction_digest` changes with the search-time patterns, since cached results are redacted.
pub fn get_aggregation_cache_key_from_request(
    req: &SearchPartitionRequest,
    histogram_interval: Option<i64>,
    histogram_offset: i64,
    redaction_digest: Option<&str>,
) -> u64 {
    // Bump whenever cached partial states can change shape, e.g. on a DataFusion upgrade:
    // files are read back by column position and an older layout no longer lines up.
    let mut hash_body = vec!["aggregation-v3".to_string(), req.sql.clone()];
    // `histogram(_timestamp)` buckets by the time range, so equal SQL can hold different buckets.
    if let Some(interval) = histogram_interval {
        hash_body.push(format!("histogram_interval={interval}"));
    }
    // The pinned offset, not the zone name: one zone shifts its buckets across DST.
    if histogram_offset != 0 {
        hash_body.push(format!("histogram_offset={histogram_offset}"));
    }
    if let Some(vrl_function) = &req.query_fn {
        hash_body.push(vrl_function.to_string());
    }
    if !req.regions.is_empty() {
        hash_body.extend(req.regions.clone());
    }
    if !req.clusters.is_empty() {
        hash_body.extend(req.clusters.clone());
    }
    if let Some(digest) = redaction_digest {
        hash_body.push(digest.to_string());
    }
    config::utils::hash::sum64(&hash_body.join(","))
}

#[cfg(test)]
mod tests {
    use arrow::{
        array::{BinaryArray, Float64Array, Int32Array, ListArray, StringArray, StructArray},
        buffer::OffsetBuffer,
        datatypes::{Fields, Schema},
    };

    use super::*;

    #[test]
    fn timezone_aggregation_cache_key_excludes_legacy() {
        let req: SearchPartitionRequest = serde_json::from_value(serde_json::json!({
            "sql": "SELECT count(*) AS cnt FROM t GROUP BY histogram(_timestamp, '1 day')",
            "start_time": 1,
            "end_time": 2,
        }))
        .unwrap();
        let utc = get_aggregation_cache_key_from_request(&req, None, 0, None);
        assert_eq!(
            utc,
            get_aggregation_cache_key_from_request(&req, None, 0, None)
        );
        assert_ne!(
            utc,
            config::utils::hash::sum64(&req.sql),
            "legacy key must not match"
        );
    }

    #[test]
    fn aggregation_cache_key_separates_histogram_intervals() {
        let req: SearchPartitionRequest = serde_json::from_value(serde_json::json!({
            "sql": "SELECT histogram(_timestamp) AS ts, count(*) AS c FROM t GROUP BY ts ORDER BY c DESC",
            "start_time": 1,
            "end_time": 2,
        }))
        .unwrap();
        let minute = get_aggregation_cache_key_from_request(&req, Some(60), 0, None);
        assert_eq!(
            minute,
            get_aggregation_cache_key_from_request(&req, Some(60), 0, None)
        );
        assert_ne!(
            minute,
            get_aggregation_cache_key_from_request(&req, Some(30), 0, None)
        );
        assert_ne!(
            minute,
            get_aggregation_cache_key_from_request(&req, None, 0, None)
        );
    }

    #[test]
    fn aggregation_cache_key_separates_histogram_offsets() {
        let req: SearchPartitionRequest = serde_json::from_value(serde_json::json!({
            "sql": "SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM t GROUP BY ts",
            "start_time": 1,
            "end_time": 2,
        }))
        .unwrap();
        let utc = get_aggregation_cache_key_from_request(&req, Some(86_400), 0, None);
        let legacy_utc = config::utils::hash::sum64(&format!(
            "aggregation-v3,{},histogram_interval=86400",
            req.sql
        ));
        assert_eq!(utc, legacy_utc, "UTC keys must not change");
        let winter =
            get_aggregation_cache_key_from_request(&req, Some(86_400), 3_600_000_000, None);
        let summer =
            get_aggregation_cache_key_from_request(&req, Some(86_400), 7_200_000_000, None);
        assert_ne!(utc, winter);
        assert_ne!(winter, summer);
    }

    #[test]
    fn aggregation_cache_key_separates_redaction_digests() {
        let req: SearchPartitionRequest = serde_json::from_value(serde_json::json!({
            "sql": "SELECT count(*) AS c FROM t",
            "start_time": 1,
            "end_time": 2,
        }))
        .unwrap();
        let plain = get_aggregation_cache_key_from_request(&req, None, 0, None);
        let first = get_aggregation_cache_key_from_request(&req, None, 0, Some("sdr=a"));
        assert_ne!(plain, first);
        assert_ne!(
            first,
            get_aggregation_cache_key_from_request(&req, None, 0, Some("sdr=b"))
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
    fn test_cast_array_recursive_string_types() {
        // Test Utf8 to Utf8View
        let array: ArrayRef = Arc::new(StringArray::from(vec!["hello", "world"]));
        let result = cast_array_recursive(&array, &DataType::Utf8, &DataType::Utf8View);
        assert!(result.is_some());
        let casted = result.unwrap();
        assert_eq!(casted.data_type(), &DataType::Utf8View);

        // Test Utf8View to LargeUtf8
        let array: ArrayRef = Arc::new(StringArray::from(vec!["foo", "bar"]));
        let result = cast_array_recursive(&array, &DataType::Utf8View, &DataType::LargeUtf8);
        assert!(result.is_some());

        // Test LargeUtf8 to Utf8
        let array: ArrayRef = Arc::new(StringArray::from(vec!["test"]));
        let result = cast_array_recursive(&array, &DataType::LargeUtf8, &DataType::Utf8);
        assert!(result.is_some());
    }

    #[test]
    fn test_cast_array_recursive_identical_types() {
        // Test that identical types return None (no cast needed)
        let array: ArrayRef = Arc::new(Int32Array::from(vec![1, 2, 3]));
        let result = cast_array_recursive(&array, &DataType::Int32, &DataType::Int32);
        assert!(result.is_none());

        // Test string types
        let array: ArrayRef = Arc::new(StringArray::from(vec!["test"]));
        let result = cast_array_recursive(&array, &DataType::Utf8, &DataType::Utf8);
        assert!(result.is_none());
    }

    #[test]
    fn test_cast_array_recursive_list_with_string() {
        // Create a List<Utf8> array
        let values = StringArray::from(vec!["a", "b", "c", "d"]);
        let offsets = OffsetBuffer::new(vec![0, 2, 4].into());
        let field = Arc::new(Field::new("item", DataType::Utf8, true));
        let list_array = ListArray::new(field.clone(), offsets, Arc::new(values), None);
        let array: ArrayRef = Arc::new(list_array);

        // Cast from List<Utf8> to List<Utf8View>
        let from_type = DataType::List(Arc::new(Field::new("item", DataType::Utf8, true)));
        let to_type = DataType::List(Arc::new(Field::new("item", DataType::Utf8View, true)));

        let result = cast_array_recursive(&array, &from_type, &to_type);
        assert!(result.is_some());

        let casted = result.unwrap();
        if let DataType::List(inner_field) = casted.data_type() {
            assert_eq!(inner_field.data_type(), &DataType::Utf8View);
        } else {
            panic!("Expected List type");
        }
    }

    #[test]
    fn test_cast_array_recursive_nested_list() {
        // Create a List<List<Utf8>> structure
        let inner_values = StringArray::from(vec!["x", "y"]);
        let inner_offsets = OffsetBuffer::new(vec![0, 1, 2].into());
        let inner_field = Arc::new(Field::new("item", DataType::Utf8, true));
        let inner_list = ListArray::new(
            inner_field.clone(),
            inner_offsets,
            Arc::new(inner_values),
            None,
        );

        let outer_offsets = OffsetBuffer::new(vec![0, 2].into());
        let outer_field = Arc::new(Field::new(
            "item",
            DataType::List(inner_field.clone()),
            true,
        ));
        let outer_list = ListArray::new(outer_field, outer_offsets, Arc::new(inner_list), None);
        let array: ArrayRef = Arc::new(outer_list);

        // Cast from List<List<Utf8>> to List<List<LargeUtf8>>
        let from_type = DataType::List(Arc::new(Field::new(
            "item",
            DataType::List(Arc::new(Field::new("item", DataType::Utf8, true))),
            true,
        )));
        let to_type = DataType::List(Arc::new(Field::new(
            "item",
            DataType::List(Arc::new(Field::new("item", DataType::LargeUtf8, true))),
            true,
        )));

        let result = cast_array_recursive(&array, &from_type, &to_type);
        assert!(result.is_some());
    }

    #[test]
    fn test_cast_array_recursive_struct_with_string() {
        // Create a Struct with (name: Utf8, age: Int32)
        let name_array = Arc::new(StringArray::from(vec!["Alice", "Bob"]));
        let age_array = Arc::new(Int32Array::from(vec![30, 25]));

        let from_fields = Fields::from(vec![
            Field::new("name", DataType::Utf8, false),
            Field::new("age", DataType::Int32, false),
        ]);
        let struct_array = StructArray::new(
            from_fields.clone(),
            vec![name_array as ArrayRef, age_array as ArrayRef],
            None,
        );
        let array: ArrayRef = Arc::new(struct_array);

        // Cast to Struct with (name: Utf8View, age: Int32)
        let from_type = DataType::Struct(from_fields);
        let to_fields = Fields::from(vec![
            Field::new("name", DataType::Utf8View, false),
            Field::new("age", DataType::Int32, false),
        ]);
        let to_type = DataType::Struct(to_fields.clone());

        let result = cast_array_recursive(&array, &from_type, &to_type);
        assert!(result.is_some());

        let casted = result.unwrap();
        if let DataType::Struct(fields) = casted.data_type() {
            assert_eq!(fields[0].data_type(), &DataType::Utf8View);
            assert_eq!(fields[1].data_type(), &DataType::Int32);
        } else {
            panic!("Expected Struct type");
        }
    }

    #[test]
    fn test_needs_recursive_cast_string_types() {
        // String type variations should return true
        assert!(needs_recursive_cast(&DataType::Utf8, &DataType::Utf8View));
        assert!(needs_recursive_cast(&DataType::LargeUtf8, &DataType::Utf8));
        assert!(needs_recursive_cast(
            &DataType::Utf8View,
            &DataType::LargeUtf8
        ));

        // Same string type should return false
        assert!(!needs_recursive_cast(&DataType::Utf8, &DataType::Utf8));
    }

    #[test]
    fn test_needs_recursive_cast_list_types() {
        // List with different inner types
        let from_list = DataType::List(Arc::new(Field::new("item", DataType::Utf8, true)));
        let to_list = DataType::List(Arc::new(Field::new("item", DataType::Utf8View, true)));
        assert!(needs_recursive_cast(&from_list, &to_list));

        // List with same inner types
        let same_list = DataType::List(Arc::new(Field::new("item", DataType::Int32, true)));
        assert!(!needs_recursive_cast(&same_list, &same_list));
    }

    #[test]
    fn test_needs_recursive_cast_struct_types() {
        // Struct with different field types
        let from_fields = Fields::from(vec![Field::new("name", DataType::Utf8, false)]);
        let to_fields = Fields::from(vec![Field::new("name", DataType::Utf8View, false)]);
        let from_struct = DataType::Struct(from_fields);
        let to_struct = DataType::Struct(to_fields);
        assert!(needs_recursive_cast(&from_struct, &to_struct));

        // Struct with same field types
        let same_fields = Fields::from(vec![Field::new("id", DataType::Int32, false)]);
        let same_struct = DataType::Struct(same_fields);
        assert!(!needs_recursive_cast(&same_struct, &same_struct));
    }

    #[test]
    fn test_cast_array_recursive_incompatible_types() {
        // Test that incompatible types return None
        let array: ArrayRef = Arc::new(Int32Array::from(vec![1, 2, 3]));
        let result = cast_array_recursive(&array, &DataType::Int32, &DataType::Float64);
        assert!(result.is_none());

        // Test string to int (should return None as we don't handle this)
        let array: ArrayRef = Arc::new(StringArray::from(vec!["test"]));
        let result = cast_array_recursive(&array, &DataType::Utf8, &DataType::Int32);
        assert!(result.is_none());
    }
}
