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
    cmp::{max, min},
    io::Cursor,
    path::PathBuf,
    pin::Pin,
    sync::Arc,
};

use arrow::{
    array::StructArray,
    datatypes::{DataType, Field},
    error::ArrowError,
    record_batch::RecordBatch,
};
use arrow_schema::Schema;
use futures::{Stream, StreamExt, TryStreamExt};
use parquet::{
    arrow::{
        AsyncArrowWriter, ParquetRecordBatchStreamBuilder, arrow_reader::ArrowReaderMetadata,
        async_writer::AsyncFileWriter,
    },
    basic::{Compression, Encoding},
    file::{metadata::KeyValue, properties::WriterProperties},
};
use serde::{Deserialize, Serialize};
use vortex::{
    VortexSessionDefault,
    array::{ArrayRef, VortexSessionExecute},
    arrow::{ArrowSessionExt, ExecuteArrowExt},
    buffer::Buffer,
    file::OpenOptionsSessionExt,
    io::session::RuntimeSessionExt,
    session::VortexSession,
};

use crate::{FileFormat, config::*, ider, meta::stream::FileMeta, utils::json};

/// Key of the vortex metadata segment carrying the o2 [`FileMeta`].
pub const VORTEX_FILE_META_KEY: &str = "o2_file_meta";
pub const DEFAULT_DICTIONARY_PAGE_SIZE_LIMIT: usize = 1024 * 1024;

/// Configuration for [`new_parquet_writer_with_options`].
pub struct ParquetWriterOptions<'a> {
    pub bloom_filter_fields: &'a [String],
    pub metadata: &'a FileMeta,
    pub write_metadata: bool,
    pub compression: Option<&'a str>,
    pub no_dict_columns: &'a [String],
}

/// Same four fields [`new_parquet_writer`] writes into the parquet footer.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct VortexFileMeta {
    min_ts: i64,
    max_ts: i64,
    records: i64,
    original_size: i64,
}

/// Encode `metadata` for the [`VORTEX_FILE_META_KEY`] segment.
pub fn encode_vortex_file_meta(metadata: &FileMeta) -> Vec<u8> {
    json::to_vec(&VortexFileMeta {
        min_ts: metadata.min_ts,
        max_ts: metadata.max_ts,
        records: metadata.records,
        original_size: metadata.original_size,
    })
    .expect("file meta is always serializable")
}

pub fn new_parquet_writer_with_options<W: AsyncFileWriter>(
    buf: W,
    schema: &Arc<Schema>,
    options: &ParquetWriterOptions<'_>,
) -> AsyncArrowWriter<W> {
    let writer_props = build_parquet_writer_properties(options);
    AsyncArrowWriter::try_new(buf, schema.clone(), Some(writer_props)).unwrap()
}

pub fn new_parquet_writer<W: AsyncFileWriter>(
    buf: W,
    schema: &Arc<Schema>,
    bloom_filter_fields: &[String],
    metadata: &FileMeta,
    write_metadata: bool,
    compression: Option<&str>,
) -> AsyncArrowWriter<W> {
    new_parquet_writer_with_options(
        buf,
        schema,
        &ParquetWriterOptions {
            bloom_filter_fields,
            metadata,
            write_metadata,
            compression,
            no_dict_columns: &[],
        },
    )
}

pub async fn write_recordbatch_to_parquet(
    schema: Arc<Schema>,
    record_batches: &[RecordBatch],
    bloom_filter_fields: &[String],
    metadata: &FileMeta,
) -> Result<Vec<u8>, anyhow::Error> {
    let mut buf = Vec::new();
    let mut writer = new_parquet_writer_with_options(
        &mut buf,
        &schema,
        &ParquetWriterOptions {
            bloom_filter_fields,
            metadata,
            write_metadata: true,
            compression: None,
            no_dict_columns: &[],
        },
    );
    for batch in record_batches {
        writer.write(batch).await?;
    }
    writer.close().await?;
    Ok(buf)
}

// parse file key to get stream_key, date_key, file_name
pub fn parse_file_key_columns(key: &str) -> Result<(String, String, String), anyhow::Error> {
    // eg: files/default/logs/olympics/2022/10/03/10/6982652937134804993_1.parquet
    let columns = key.splitn(9, '/').collect::<Vec<&str>>();
    if columns.len() < 9 {
        return Err(anyhow::anyhow!("[file_list] Invalid file path: {key}"));
    }
    // let _ = columns[0].to_string(); // files/
    let stream_key = format!("{}/{}/{}", columns[1], columns[2], columns[3]);
    let date_key = format!(
        "{}/{}/{}/{}",
        columns[4], columns[5], columns[6], columns[7]
    );
    let file_name = columns[8].to_string();
    Ok((stream_key, date_key, file_name))
}

/// Unified stream type that supports both Vortex and Parquet formats
pub type RecordBatchStream = Pin<Box<dyn Stream<Item = Result<RecordBatch, ArrowError>> + Send>>;

/// Convert a single vortex [`ArrayRef`] to an Arrow [`RecordBatch`].
pub fn vortex_array_to_record_batch(
    session: &VortexSession,
    array: ArrayRef,
    data_type: &DataType,
) -> Result<RecordBatch, ArrowError> {
    let mut ctx = session.create_execution_ctx();
    let target = Field::new("", data_type.clone(), array.dtype().is_nullable());
    let array = array
        .execute_arrow(Some(&target), &mut ctx)
        .map_err(|e| ArrowError::ExternalError(Box::new(e)))?;
    let struct_array = array
        .as_any()
        .downcast_ref::<StructArray>()
        .ok_or_else(|| {
            ArrowError::InvalidArgumentError("Expected struct array from vortex".to_string())
        })?;
    Ok(RecordBatch::from(struct_array))
}

pub async fn get_recordbatch_reader_from_bytes(
    file_format: FileFormat,
    data: bytes::Bytes,
) -> Result<(Arc<Schema>, RecordBatchStream), anyhow::Error> {
    match file_format {
        FileFormat::Parquet => {
            let arrow_reader = ParquetRecordBatchStreamBuilder::new(Cursor::new(data)).await?;
            let schema = arrow_reader.schema().clone();
            let reader = arrow_reader.with_batch_size(get_batch_size()).build()?;
            let stream: RecordBatchStream = Box::pin(reader.map_err(ArrowError::from));
            Ok((schema, stream))
        }
        FileFormat::Vortex => {
            // Read vortex file from bytes and convert to record batches
            let session = VortexSession::default().with_tokio();
            let buf = Buffer::from(data.to_vec());
            let vxf = session.open_options().open_buffer(buf)?;
            let schema = Arc::new(session.arrow().to_arrow_schema(vxf.dtype())?);
            let arrow_data_type = DataType::Struct(schema.fields().clone());
            let vortex_stream = vxf.scan()?.into_array_stream()?;

            let stream = vortex_stream.then(move |result| {
                let arrow_data_type = arrow_data_type.clone();
                let session = session.clone();
                async move {
                    match result {
                        Ok(array) => {
                            vortex_array_to_record_batch(&session, array, &arrow_data_type)
                        }
                        Err(e) => Err(ArrowError::ExternalError(Box::new(e))),
                    }
                }
            });

            let stream: RecordBatchStream = Box::pin(stream);
            Ok((schema, stream))
        }
    }
}

// should not have such function in the config
pub async fn read_recordbatch_from_bytes(
    file_format: FileFormat,
    data: bytes::Bytes,
) -> Result<(Arc<Schema>, Vec<RecordBatch>), anyhow::Error> {
    let (schema, reader) = get_recordbatch_reader_from_bytes(file_format, data).await?;
    let batches = reader.try_collect().await?;
    Ok((schema, batches))
}

pub async fn read_schema_from_file(path: &PathBuf) -> Result<Arc<Schema>, anyhow::Error> {
    // Detect file format from extension
    let path_str = path.to_str().unwrap_or("");
    let format = FileFormat::from_extension(path_str);

    match format {
        Some(FileFormat::Vortex) => {
            // Read vortex file
            let session = VortexSession::default().with_tokio();
            let vxf = session.open_options().open_path(path.clone()).await?;
            let schema = Arc::new(session.arrow().to_arrow_schema(vxf.dtype())?);
            Ok(schema)
        }
        _ => {
            // Default to parquet
            let mut file = tokio::fs::File::open(path).await?;
            let arrow_reader =
                ArrowReaderMetadata::load_async(&mut file, Default::default()).await?;
            Ok(arrow_reader.schema().clone())
        }
    }
}

pub async fn read_schema_from_bytes(
    file_format: FileFormat,
    data: &bytes::Bytes,
) -> Result<Arc<Schema>, anyhow::Error> {
    match file_format {
        FileFormat::Parquet => {
            let schema_reader = Cursor::new(data.clone());
            let arrow_reader = ParquetRecordBatchStreamBuilder::new(schema_reader).await?;
            Ok(arrow_reader.schema().clone())
        }
        FileFormat::Vortex => {
            let session = VortexSession::default().with_tokio();
            let buf = Buffer::from(data.to_vec());
            let vxf = session.open_options().open_buffer(buf)?;
            let schema = Arc::new(session.arrow().to_arrow_schema(vxf.dtype())?);
            Ok(schema)
        }
    }
}

pub async fn read_metadata_from_bytes(data: &bytes::Bytes) -> Result<FileMeta, anyhow::Error> {
    let mut meta = FileMeta::default();
    let schema_reader = Cursor::new(data.clone());
    let arrow_reader = ParquetRecordBatchStreamBuilder::new(schema_reader).await?;
    if let Some(metadata) = arrow_reader.metadata().file_metadata().key_value_metadata() {
        meta = metadata.as_slice().into();
    }
    Ok(meta)
}

pub async fn read_metadata_from_file(path: &PathBuf) -> Result<FileMeta, anyhow::Error> {
    let mut meta = FileMeta::default();
    let mut file = tokio::fs::File::open(path).await?;
    // read the file size
    let metadata = file.metadata().await?;
    let compressed_size = metadata.len();
    let arrow_reader = ArrowReaderMetadata::load_async(&mut file, Default::default()).await?;
    if let Some(metadata) = arrow_reader.metadata().file_metadata().key_value_metadata() {
        meta = metadata.as_slice().into();
    }
    meta.compressed_size = compressed_size as i64;
    Ok(meta)
}

pub fn generate_filename_with_time_range(min_ts: i64, max_ts: i64, id: u64) -> String {
    format!(
        "{}.{}.{}_{}{}",
        min_ts,
        max_ts,
        ider::generate(),
        id,
        FILE_EXT_PARQUET
    )
}

pub fn get_memtable_id_from_file_name(file_name: &str) -> u64 {
    // Remove extension by finding the last dot and taking everything before it
    // If no dot exists, use the entire filename
    let stem = file_name
        .rfind('.')
        .map(|pos| &file_name[..pos])
        .unwrap_or(file_name);
    // Get the part after the last underscore
    stem.rsplit('_')
        .next()
        .and_then(|id_str| id_str.parse::<u64>().ok())
        .unwrap_or_default()
}

pub fn parse_time_range_from_filename(mut name: &str) -> (i64, i64) {
    if let Some(v) = name.rfind('/') {
        name = &name[v + 1..];
    }
    let columns = name.split('.').collect::<Vec<&str>>();
    if columns.len() < 4 {
        return (0, 0);
    }
    let min_ts = columns[0].parse::<i64>().unwrap_or(0);
    let max_ts = columns[1].parse::<i64>().unwrap_or(0);
    (min_ts, max_ts)
}

fn build_parquet_writer_properties(options: &ParquetWriterOptions<'_>) -> WriterProperties {
    let cfg = get_config();
    let compression = options
        .compression
        .unwrap_or(&cfg.common.parquet_compression);
    let mut writer_props = WriterProperties::builder()
        .set_write_batch_size(cfg.limit.batch_size)
        .set_max_row_group_row_count(Some(PARQUET_MAX_ROW_GROUP_SIZE))
        .set_dictionary_page_size_limit(DEFAULT_DICTIONARY_PAGE_SIZE_LIMIT)
        .set_compression(get_parquet_compression(compression))
        .set_column_dictionary_enabled(TIMESTAMP_COL_NAME.into(), false)
        .set_column_encoding(TIMESTAMP_COL_NAME.into(), Encoding::DELTA_BINARY_PACKED)
        .set_column_dictionary_enabled(ORIGINAL_DATA_COL_NAME.into(), false)
        .set_column_encoding(ORIGINAL_DATA_COL_NAME.into(), Encoding::PLAIN)
        .set_column_dictionary_enabled(ALL_VALUES_COL_NAME.into(), false)
        .set_column_encoding(ALL_VALUES_COL_NAME.into(), Encoding::PLAIN);
    for col in options.no_dict_columns {
        if col != TIMESTAMP_COL_NAME {
            writer_props = writer_props
                .set_column_dictionary_enabled(col.as_str().into(), false)
                .set_column_encoding(col.as_str().into(), Encoding::PLAIN);
        }
    }
    if cfg.common.timestamp_compression_disabled {
        writer_props = writer_props
            .set_column_compression(TIMESTAMP_COL_NAME.into(), Compression::UNCOMPRESSED);
    }
    if options.write_metadata {
        writer_props = writer_props.set_key_value_metadata(Some(vec![
            KeyValue::new("min_ts".to_string(), options.metadata.min_ts.to_string()),
            KeyValue::new("max_ts".to_string(), options.metadata.max_ts.to_string()),
            KeyValue::new("records".to_string(), options.metadata.records.to_string()),
            KeyValue::new(
                "original_size".to_string(),
                options.metadata.original_size.to_string(),
            ),
        ]));
    }

    // Bloom filter stored by row_group; clamp NDV to cap memory usage.
    let mut bf_ndv = min(
        options.metadata.records as u64,
        PARQUET_MAX_ROW_GROUP_SIZE as u64,
    );
    if bf_ndv > 1000 {
        bf_ndv = max(1000, bf_ndv / 100);
    }
    if cfg.common.bloom_filter_parquet_enabled {
        let mut fields = options.bloom_filter_fields.to_vec();
        fields.sort();
        fields.dedup();
        for field in fields {
            writer_props = writer_props
                .set_column_bloom_filter_enabled(field.as_str().into(), true)
                .set_column_bloom_filter_fpp(field.as_str().into(), DEFAULT_BLOOM_FILTER_FPP)
                .set_column_bloom_filter_max_ndv(field.into(), bf_ndv);
        }
    }
    writer_props.build()
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::{
        array::{Int32Array, StringArray},
        datatypes::{DataType, Field, Metadata, Schema},
        record_batch::RecordBatch,
    };

    use super::*;

    fn create_test_batch() -> (Arc<Schema>, RecordBatch) {
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int32, false),
            Field::new("name", DataType::Utf8, false),
        ]));

        let id_array = Int32Array::from(vec![1, 2, 3]);
        let name_array = StringArray::from(vec!["Alice", "Bob", "Charlie"]);

        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(id_array), Arc::new(name_array)],
        )
        .unwrap();

        (schema, batch)
    }

    #[test]
    fn test_get_memtable_id_complex_real_world() {
        // Real-world complex case from the issue
        let file_name =
            "1765538190188506.1765538190416169.7405204004302487552_1765538214467130.parquet";
        assert_eq!(get_memtable_id_from_file_name(file_name), 1765538214467130);
    }

    #[test]
    fn test_get_memtable_id_no_extension() {
        // No extension
        let file_name = "file_555666777";
        assert_eq!(get_memtable_id_from_file_name(file_name), 555666777);
    }

    #[test]
    fn test_get_memtable_id_invalid_number() {
        // Invalid number after underscore - should return 0
        let file_name = "file_notanumber.parquet";
        assert_eq!(get_memtable_id_from_file_name(file_name), 0);
    }

    #[test]
    fn test_get_memtable_id_empty_string() {
        // Empty string
        assert_eq!(get_memtable_id_from_file_name(""), 0);
    }

    #[test]
    fn test_get_memtable_id_max_u64() {
        // Test with max u64 value
        let file_name = "file_18446744073709551615.parquet";
        assert_eq!(get_memtable_id_from_file_name(file_name), u64::MAX);
    }

    #[tokio::test]
    async fn test_write_and_read_recordbatch() {
        let (schema, batch) = create_test_batch();
        let metadata = FileMeta {
            min_ts: 1000,
            max_ts: 2000,
            records: 3,
            original_size: 100,
            ..Default::default()
        };

        // Write to parquet
        let data = write_recordbatch_to_parquet(
            schema.clone(),
            std::slice::from_ref(&batch),
            &["name".to_string()],
            &metadata,
        )
        .await
        .unwrap();

        // Read back
        let (read_schema, read_batches) =
            read_recordbatch_from_bytes(FileFormat::Parquet, bytes::Bytes::from(data))
                .await
                .unwrap();

        let read_schema = read_schema
            .as_ref()
            .clone()
            .with_metadata(Metadata::default());
        assert_eq!(Arc::new(read_schema), schema);
        assert_eq!(read_batches.len(), 1);
        assert_eq!(read_batches[0], batch);
    }

    #[tokio::test]
    async fn test_read_metadata() {
        let (schema, batch) = create_test_batch();
        let metadata = FileMeta {
            min_ts: 1000,
            max_ts: 2000,
            records: 3,
            original_size: 100,
            ..Default::default()
        };

        // Write to parquet
        let data = write_recordbatch_to_parquet(schema, &[batch], &["name".to_string()], &metadata)
            .await
            .unwrap();

        // Read metadata
        let read_metadata = read_metadata_from_bytes(&bytes::Bytes::from(data))
            .await
            .unwrap();

        assert_eq!(read_metadata.min_ts, metadata.min_ts);
        assert_eq!(read_metadata.max_ts, metadata.max_ts);
        assert_eq!(read_metadata.records, metadata.records);
        assert_eq!(read_metadata.original_size, metadata.original_size);
    }

    #[test]
    fn test_encode_decode_vortex_file_meta() {
        let metadata = FileMeta {
            min_ts: -1,
            max_ts: i64::MAX,
            records: 7,
            original_size: 8,
            compressed_size: 9,
            index_size: 10,
            mindex_size: 0,
            bloom_ver: 11,
            flattened: true,
        };
        let decoded: VortexFileMeta =
            json::from_slice(&encode_vortex_file_meta(&metadata)).unwrap();
        assert_eq!(decoded.min_ts, metadata.min_ts);
        assert_eq!(decoded.max_ts, metadata.max_ts);
        assert_eq!(decoded.records, metadata.records);
        assert_eq!(decoded.original_size, metadata.original_size);

        // unknown and missing keys are tolerated
        let decoded: VortexFileMeta = json::from_slice(br#"{"min_ts":5,"future":true}"#).unwrap();
        assert_eq!(decoded.min_ts, 5);
        assert_eq!(decoded.max_ts, 0);
    }

    #[test]
    fn test_parse_file_key_columns() {
        let key = "files/default/logs/olympics/2022/10/03/10/6982652937134804993_1.parquet";
        let (stream_key, date_key, file_name) = parse_file_key_columns(key).unwrap();

        assert_eq!(stream_key, "default/logs/olympics");
        assert_eq!(date_key, "2022/10/03/10");
        assert_eq!(file_name, "6982652937134804993_1.parquet");
    }

    #[test]
    fn test_parse_file_key_columns_invalid() {
        let key = "invalid/path";
        let result = parse_file_key_columns(key);
        assert!(result.is_err());
    }

    #[test]
    fn test_generate_filename_with_time_range() {
        let filename = generate_filename_with_time_range(1000, 2000, 1);
        assert!(filename.ends_with(FILE_EXT_PARQUET));
        assert!(filename.starts_with("1000.2000."));
        assert!(filename.contains("_1.parquet"));
    }

    #[test]
    fn test_parse_time_range_from_filename() {
        let filename = "1000.2000.123456789.parquet";
        let (min_ts, max_ts) = parse_time_range_from_filename(filename);
        assert_eq!(min_ts, 1000);
        assert_eq!(max_ts, 2000);
    }

    #[test]
    fn test_parse_time_range_from_filename_with_path() {
        let filename = "/path/to/1000.2000.123456789.parquet";
        let (min_ts, max_ts) = parse_time_range_from_filename(filename);
        assert_eq!(min_ts, 1000);
        assert_eq!(max_ts, 2000);
    }

    #[test]
    fn test_parse_time_range_from_filename_invalid() {
        let filename = "invalid.parquet";
        let (min_ts, max_ts) = parse_time_range_from_filename(filename);
        assert_eq!(min_ts, 0);
        assert_eq!(max_ts, 0);
    }

    #[test]
    fn test_parse_time_range_backwards_compatible() {
        // Test that parse_time_range_from_filename still works with new format
        let new_format = "1000.2000.12345.abc123.parquet";
        let (min_ts, max_ts) = parse_time_range_from_filename(new_format);
        assert_eq!(min_ts, 1000);
        assert_eq!(max_ts, 2000);

        // Test with old format
        let old_format = "1000.2000.abc123.parquet";
        let (min_ts, max_ts) = parse_time_range_from_filename(old_format);
        assert_eq!(min_ts, 1000);
        assert_eq!(max_ts, 2000);
    }

    #[test]
    fn test_default_dictionary_page_size_limit_is_1_mib() {
        let meta = FileMeta::default();
        let props = build_parquet_writer_properties(&ParquetWriterOptions {
            bloom_filter_fields: &[],
            metadata: &meta,
            write_metadata: false,
            compression: Some("none"),
            no_dict_columns: &[],
        });
        assert_eq!(props.dictionary_page_size_limit(), 1024 * 1024);
    }

    #[tokio::test]
    async fn test_no_dict_only_disables_raw_payload_and_explicit_fts_columns() {
        let n = 128usize;
        let schema = Arc::new(Schema::new(vec![
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("host", DataType::Utf8, false),
            Field::new("pod", DataType::Utf8, false),
            Field::new("path", DataType::Utf8, false),
            Field::new("service", DataType::Utf8, false),
            Field::new("level", DataType::Utf8, false),
            Field::new(ORIGINAL_DATA_COL_NAME, DataType::Utf8, false),
            Field::new(ALL_VALUES_COL_NAME, DataType::Utf8, false),
            Field::new("message", DataType::Utf8, false),
        ]));

        let ts_col = arrow::array::Int64Array::from((0..n as i64).collect::<Vec<_>>());
        let host_col =
            StringArray::from((0..n).map(|i| format!("host-{i:04}")).collect::<Vec<_>>());
        let pod_col = StringArray::from((0..n).map(|i| format!("pod-{i:04}")).collect::<Vec<_>>());
        let path_col = StringArray::from(
            (0..n)
                .map(|i| format!("/api/v1/items/{i}"))
                .collect::<Vec<_>>(),
        );
        let service_col = StringArray::from(
            (0..n)
                .map(|i| ["auth", "billing", "gateway"][i % 3])
                .collect::<Vec<_>>(),
        );
        let level_col = StringArray::from(
            (0..n)
                .map(|i| ["INFO", "WARN", "ERROR", "DEBUG"][i % 4])
                .collect::<Vec<_>>(),
        );
        let original_col = StringArray::from(
            (0..n)
                .map(|i| format!(r#"{{"i":{i},"payload":"{}"}}"#, "x".repeat(64)))
                .collect::<Vec<_>>(),
        );
        let all_values_col = StringArray::from(
            (0..n)
                .map(|i| format!("all values line {i} {}", "y".repeat(64)))
                .collect::<Vec<_>>(),
        );
        let message_col = StringArray::from(
            (0..n)
                .map(|i| format!("fts log message {i} {}", "z".repeat(64)))
                .collect::<Vec<_>>(),
        );

        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(ts_col),
                Arc::new(host_col),
                Arc::new(pod_col),
                Arc::new(path_col),
                Arc::new(service_col),
                Arc::new(level_col),
                Arc::new(original_col),
                Arc::new(all_values_col),
                Arc::new(message_col),
            ],
        )
        .unwrap();

        let metadata = FileMeta {
            min_ts: 0,
            max_ts: (n - 1) as i64,
            records: n as i64,
            original_size: 4096,
            ..Default::default()
        };
        let mut buf = Vec::new();
        let no_dict_columns = vec![TIMESTAMP_COL_NAME.to_string(), "message".to_string()];
        let mut writer = new_parquet_writer_with_options(
            &mut buf,
            &schema,
            &ParquetWriterOptions {
                bloom_filter_fields: &["host".to_string()],
                metadata: &metadata,
                write_metadata: true,
                compression: None,
                no_dict_columns: &no_dict_columns,
            },
        );
        writer.write(&batch).await.unwrap();
        writer.close().await.unwrap();
        let bytes = bytes::Bytes::from(buf);

        let builder = ParquetRecordBatchStreamBuilder::new(Cursor::new(bytes.clone()))
            .await
            .unwrap();
        let rg = builder.metadata().row_group(0);
        // `_timestamp` keeps DELTA_BINARY_PACKED even when passed in `no_dict_columns`.
        assert!(rg.column(0).dictionary_page_offset().is_none());
        assert!(
            rg.column(0)
                .encodings()
                .any(|e| e == Encoding::DELTA_BINARY_PACKED)
        );
        // Cardinality columns keep dictionary pages even when all 128 values are distinct.
        assert!(rg.column(1).dictionary_page_offset().is_some());
        assert!(rg.column(2).dictionary_page_offset().is_some());
        assert!(rg.column(3).dictionary_page_offset().is_some());
        assert!(rg.column(4).dictionary_page_offset().is_some());
        assert!(rg.column(5).dictionary_page_offset().is_some());
        // Raw payload and explicit FTS columns skip dictionary pages.
        assert!(rg.column(6).dictionary_page_offset().is_none());
        assert!(rg.column(7).dictionary_page_offset().is_none());
        assert!(rg.column(8).dictionary_page_offset().is_none());

        let (read_schema, read_batches) = read_recordbatch_from_bytes(FileFormat::Parquet, bytes)
            .await
            .unwrap();
        let read_schema = read_schema
            .as_ref()
            .clone()
            .with_metadata(Metadata::default());
        assert_eq!(Arc::new(read_schema), schema);
        assert_eq!(read_batches.len(), 1);
        assert_eq!(read_batches[0], batch);
    }
}
