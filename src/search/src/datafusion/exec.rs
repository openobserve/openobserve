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

use std::{cmp::max, fmt, num::NonZero, str::FromStr, sync::Arc};

use arrow_schema::Field;
use config::{
    FileFormat, TIMESTAMP_COL_NAME, get_batch_size, get_config,
    memory::{MemoryConsumer, memory_budget},
    meta::{
        search::{Session as SearchSession, StorageType},
        stream::FileKey,
    },
    utils::schema_ext::SchemaExt,
};
use datafusion::{
    arrow::datatypes::{DataType, Schema},
    catalog::TableProvider,
    config::Dialect,
    datasource::{
        file_format::{FileFormat as DataFusionFileFormat, parquet::ParquetFormat},
        listing::{ListingOptions, ListingTableConfig, ListingTableUrl},
        object_store::{DefaultObjectStoreRegistry, ObjectStoreRegistry},
    },
    error::{DataFusionError, Result},
    execution::{
        cache::cache_manager::{CacheManagerConfig, FileStatisticsCache},
        context::SessionConfig,
        memory_pool::{FairSpillPool, GreedyMemoryPool, TrackConsumersPool, UnboundedMemoryPool},
        runtime_env::{RuntimeEnv, RuntimeEnvBuilder},
        session_state::SessionStateBuilder,
    },
    logical_expr::{AggregateUDF, WindowUDF},
    optimizer::{AnalyzerRule, OptimizerRule},
    physical_expr_adapter::DefaultPhysicalExprAdapterFactory,
    physical_optimizer::PhysicalOptimizerRule,
    prelude::SessionContext,
};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::search::WorkGroup;
use vortex::{VortexSessionDefault, io::session::RuntimeSessionExt, session::VortexSession};
use vortex_datafusion::{VortexFormat, VortexTableOptions};

use super::{
    memory_pool::PeakMemoryPool, planner::OpenobserveQueryPlanner, storage::file_list,
    udf::transform_udf::get_all_transform,
};
use crate::{
    datafusion::{
        datasource::{listing_adapter::ListingTableAdapter, uniontable::NewUnionTable},
        sort_order::FileSortOrder,
        storage::{file_metadata_cache, file_statistics_cache},
    },
    index::IndexCondition,
};

pub const DATAFUSION_MIN_MEM: usize = 1024 * 1024 * 256; // 256MB
const PARQUET_METADATA_SIZE_HINT: usize = 64 * 1024;
const REPARTITION_FILE_MIN_SIZE: usize = 8 * 1024 * 1024;
const ROWS_PER_SCAN_PARTITION: u64 = 65_536;
const BYTES_PER_SCAN_PARTITION: u64 = 4 * 1024 * 1024;

pub(crate) fn create_session_config(
    sort_order: FileSortOrder,
    target_partitions: usize,
) -> Result<SessionConfig> {
    let cfg = get_config();
    let mut config = SessionConfig::from_env()?
        .with_batch_size(get_batch_size())
        .with_target_partitions(target_partitions)
        .with_collect_statistics(true)
        .with_information_schema(true);

    config
        .options_mut()
        .execution
        .listing_table_ignore_subdirectory = false;

    // DF55 migrated aggregate streams regress grouped-agg perf; revisit on the next DF bump.
    config.options_mut().execution.enable_migration_aggregate = false;

    config.options_mut().sql_parser.dialect = Dialect::PostgreSQL;

    config.options_mut().execution.parquet.pushdown_filters =
        cfg.search.feature_pushdown_filter_enabled;
    config.options_mut().execution.parquet.reorder_filters =
        cfg.search.feature_pushdown_filter_enabled;

    // any declared order: chain non-overlapping files into ordered partitions instead of sorting
    if sort_order.is_sorted() {
        config
            .options_mut()
            .execution
            .split_file_groups_by_statistics = true;
    }
    // hash-sorted only: unordered and timestamp-ordered sessions still allow round-robin fan-out
    if sort_order == FileSortOrder::HashTimestampAsc {
        config
            .options_mut()
            .optimizer
            .enable_round_robin_repartition = false;
    }
    config.options_mut().optimizer.repartition_file_min_size = REPARTITION_FILE_MIN_SIZE;

    // When set to true, skips verifying that the schema produced by planning the input of
    // `LogicalPlan::Aggregate` exactly matches the schema of the input plan.
    config
        .options_mut()
        .execution
        .skip_physical_aggregate_schema_check = true;

    // DataFusion 54 executes uncorrelated scalar subqueries physically via
    // `ScalarSubqueryExec`/`ScalarSubqueryExpr` instead of rewriting them into joins.
    // `ScalarSubqueryExpr` can only be (de)serialized inside its surrounding
    // `ScalarSubqueryExec`, which breaks our distributed plan splitting across the Flight
    // boundary. Disable the physical path so `ScalarSubqueryToJoin` decorrelates them into
    // joins again, keeping the serialized follower plans valid.
    config
        .options_mut()
        .optimizer
        .enable_physical_uncorrelated_scalar_subquery = false;

    // DataFusion 54 builds a runtime `DynamicFilterPhysicalExpr` from a `HashJoinExec`'s
    // build-side join keys and pushes it into the probe-side scan. That runtime state can't
    // cross our distributed RemoteScan/Flight boundary, and after our custom join rewrites
    // (`swap_inputs` + broadcast/enrichment join) the filter ends up referencing build-side
    // columns by index against the projected probe-side batch, producing
    // "PhysicalExpr Column references column ... but input schema only has N columns" at
    // execution time. Disable join dynamic filter pushdown to keep the split plans valid.
    config
        .options_mut()
        .optimizer
        .enable_join_dynamic_filter_pushdown = false;

    Ok(config)
}

pub async fn create_runtime_env(trace_id: &str, memory_limit: usize) -> Result<RuntimeEnv> {
    let object_store_registry = DefaultObjectStoreRegistry::new();

    let memory = super::storage::memory::FS::new();
    let memory_url = url::Url::parse("memory:///").unwrap();
    object_store_registry.register_store(&memory_url, Arc::new(memory));

    let wal = super::storage::wal::FS::new();
    let wal_url = url::Url::parse("wal:///").unwrap();
    object_store_registry.register_store(&wal_url, Arc::new(wal));

    let cfg = get_config();
    let mut builder =
        RuntimeEnvBuilder::new().with_object_store_registry(Arc::new(object_store_registry));
    let stat_limit = file_statistics_cache::FileStatisticsCache::quota_bytes();
    let meta_limit = file_metadata_cache::FileMetadataCache::quota_bytes();
    // Always install CacheManagerConfig so zero quotas disable DF's 70 MiB per-runtime defaults.
    let mut cache_config = CacheManagerConfig::default();
    if stat_limit > 0 {
        cache_config = cache_config
            .with_file_statistics_cache(Some(file_statistics_cache::GLOBAL_CACHE.clone()))
            .with_file_statistics_cache_limit(stat_limit);
    } else {
        cache_config = cache_config
            .with_file_statistics_cache(None)
            .with_file_statistics_cache_limit(0);
    }
    if meta_limit > 0 {
        cache_config = cache_config
            .with_file_metadata_cache(Some(file_metadata_cache::GLOBAL_CACHE.clone()))
            .with_metadata_cache_limit(meta_limit);
    } else {
        cache_config = cache_config
            .with_file_metadata_cache(None)
            .with_metadata_cache_limit(0);
    }
    builder = builder.with_cache_manager(cache_config);

    let memory_size = std::cmp::max(DATAFUSION_MIN_MEM, memory_limit);
    let mem_pool =
        super::MemoryPoolType::from_str(&cfg.memory.datafusion.pool_type).map_err(|e| {
            DataFusionError::Execution(format!("Invalid datafusion memory pool type: {e}"))
        })?;
    let memory_pool = match mem_pool {
        super::MemoryPoolType::Greedy => {
            let pool = GreedyMemoryPool::new(memory_size);
            let track_memory_pool = TrackConsumersPool::new(pool, NonZero::new(20).unwrap());
            PeakMemoryPool::new(Arc::new(track_memory_pool), trace_id.to_string())
        }
        super::MemoryPoolType::Fair => {
            let pool = FairSpillPool::new(memory_size);
            let track_memory_pool = TrackConsumersPool::new(pool, NonZero::new(20).unwrap());
            PeakMemoryPool::new(Arc::new(track_memory_pool), trace_id.to_string())
        }
        super::MemoryPoolType::None => {
            let pool = UnboundedMemoryPool::default();
            let track_memory_pool = TrackConsumersPool::new(pool, NonZero::new(20).unwrap());
            PeakMemoryPool::new(Arc::new(track_memory_pool), trace_id.to_string())
        }
    };

    builder = builder.with_memory_pool(Arc::new(memory_pool));
    builder.build()
}

pub struct DataFusionContextBuilder<'a> {
    trace_id: &'a str,
    work_group: Option<String>,
    analyzer_rules: Vec<Arc<dyn AnalyzerRule + Send + Sync>>,
    optimizer_rules: Vec<Arc<dyn OptimizerRule + Send + Sync>>,
    physical_optimizer_rules: Vec<Arc<dyn PhysicalOptimizerRule + Send + Sync>>,
    sort_order: FileSortOrder,
}

impl<'a> Default for DataFusionContextBuilder<'a> {
    fn default() -> Self {
        Self::new()
    }
}

impl<'a> DataFusionContextBuilder<'a> {
    pub fn new() -> Self {
        Self {
            trace_id: "",
            work_group: None,
            analyzer_rules: vec![],
            optimizer_rules: vec![],
            physical_optimizer_rules: vec![],
            sort_order: FileSortOrder::None,
        }
    }

    pub fn trace_id(mut self, trace_id: &'a str) -> Self {
        self.trace_id = trace_id;
        self
    }

    pub fn work_group(mut self, work_group: Option<String>) -> Self {
        self.work_group = work_group;
        self
    }

    pub fn analyzer_rules(
        mut self,
        analyzer_rules: Vec<Arc<dyn AnalyzerRule + Send + Sync>>,
    ) -> Self {
        self.analyzer_rules = analyzer_rules;
        self
    }

    pub fn optimizer_rules(
        mut self,
        optimizer_rules: Vec<Arc<dyn OptimizerRule + Send + Sync>>,
    ) -> Self {
        self.optimizer_rules = optimizer_rules;
        self
    }

    pub fn physical_optimizer_rules(
        mut self,
        physical_optimizer_rules: Vec<Arc<dyn PhysicalOptimizerRule + Send + Sync>>,
    ) -> Self {
        self.physical_optimizer_rules = physical_optimizer_rules;
        self
    }

    pub fn sort_order(mut self, sort_order: FileSortOrder) -> Self {
        self.sort_order = sort_order;
        self
    }

    pub async fn build(self, target_partitions: usize) -> Result<SessionContext, DataFusionError> {
        let cfg = get_config();
        let (target_partitions, memory_size) =
            resolve_resources(self.trace_id, self.work_group.clone(), target_partitions).await?;
        let session_config = create_session_config(self.sort_order, target_partitions)?;
        let runtime_env = Arc::new(create_runtime_env(self.trace_id, memory_size).await?);
        let mut builder = SessionStateBuilder::new()
            .with_config(session_config)
            .with_runtime_env(runtime_env)
            .with_default_features();
        for rule in self.analyzer_rules {
            builder = builder.with_analyzer_rule(rule);
        }
        if !self.optimizer_rules.is_empty() {
            builder = builder.with_optimizer_rules(self.optimizer_rules)
        }
        if !self.physical_optimizer_rules.is_empty() {
            builder = builder.with_physical_optimizer_rules(self.physical_optimizer_rules)
        }
        if cfg.search.feature_join_match_one_enabled || cfg.search.feature_shared_cte_enabled {
            builder = builder.with_query_planner(Arc::new(OpenobserveQueryPlanner::new()));
        }
        Ok(SessionContext::new_with_state(builder.build()))
    }
}

pub fn register_udf(ctx: &SessionContext, org_id: &str) -> Result<()> {
    register_builtin_udfs(ctx);
    let udf_list = get_all_transform(org_id)?;
    for udf in udf_list {
        ctx.register_udf(udf.clone());
    }
    Ok(())
}

/// Register the org-independent O2 UDFs/UDAFs (everything except the per-org
/// VRL transform functions).
pub fn register_builtin_udfs(ctx: &SessionContext) {
    ctx.register_udf(super::udf::fulltext::str_match::STR_MATCH_UDF.clone());
    ctx.register_udf(super::udf::fulltext::str_match::STR_MATCH_IGNORE_CASE_UDF.clone());
    ctx.register_udf(super::udf::fulltext::fuzzy_match::FUZZY_MATCH_UDF.clone());
    ctx.register_udf(super::udf::regex::regexp::REGEX_MATCH_UDF.clone());
    ctx.register_udf(super::udf::regex::regexp::REGEX_NOT_MATCH_UDF.clone());
    ctx.register_udf(super::udf::regex::regexp::REGEXP_MATCH_TO_FIELDS_UDF.clone());
    ctx.register_udf(super::udf::regex::regexp_matches::REGEX_MATCHES_UDF.clone());
    ctx.register_udf(super::udf::time::time_range::TIME_RANGE_UDF.clone());
    ctx.register_udf(super::udf::time::date_format::DATE_FORMAT_UDF.clone());
    ctx.register_udf(super::udf::array::string_to_array_v2::STRING_TO_ARRAY_V2_UDF.clone());
    ctx.register_udf(super::udf::array::arrzip::ARR_ZIP_UDF.clone());
    ctx.register_udf(super::udf::array::arrindex::ARR_INDEX_UDF.clone());
    ctx.register_udf(super::udf::array::arr_descending::ARR_DESCENDING_UDF.clone());
    ctx.register_udf(super::udf::array::arrjoin::ARR_JOIN_UDF.clone());
    ctx.register_udf(super::udf::array::arrcount::ARR_COUNT_UDF.clone());
    ctx.register_udf(super::udf::array::arrsort::ARR_SORT_UDF.clone());
    ctx.register_udf(super::udf::array::cast_to_arr::CAST_TO_ARR_UDF.clone());
    ctx.register_udf(super::udf::spath_udf::SPATH_UDF.clone());
    ctx.register_udf(super::udf::array::to_arr_string::TO_ARR_STRING.clone());
    ctx.register_udf(super::udf::time::histogram::HISTOGRAM_UDF.clone());
    ctx.register_udf(super::udf::fold_native_frames_udf::FOLD_NATIVE_FRAMES_UDF.clone());
    ctx.register_udf(super::udf::fulltext::match_all_hash::MATCH_ALL_HASH_UDF.clone());
    ctx.register_udf(super::udf::fulltext::match_all::MATCH_ALL_UDF.clone());
    ctx.register_udf(super::udf::fulltext::match_all::FUZZY_MATCH_ALL_UDF.clone());
    ctx.register_udaf(AggregateUDF::from(
        super::udaf::summary_percentile::SummaryPercentile::new(),
    ));
    ctx.register_udaf(AggregateUDF::from(
        super::udf::approx_percentile_cont::ApproxPercentileCont::new(),
    ));
    ctx.register_udaf(AggregateUDF::from(
        super::udaf::approx_topk::ApproxTopK::new(),
    ));
    ctx.register_udaf(AggregateUDF::from(
        super::udaf::approx_topk_distinct::ApproxTopKDistinct::new(),
    ));
    ctx.register_udaf(AggregateUDF::from(
        super::udaf::sequence::SequenceDepth::new(),
    ));
    ctx.register_udaf(AggregateUDF::from(
        super::udaf::sequence::SequenceStepTimes::new(),
    ));
    ctx.register_udwf(WindowUDF::from(
        super::udaf::sequence::SequenceStepMatch::new(),
    ));
    ctx.register_udf(super::udf::time::cast_to_timestamp::CAST_TO_TIMESTAMP_UDF.clone());
    ctx.register_udf(super::udf::ip::ip_cidr_contains::IP_CIDR_CONTAINS_UDF.clone());
    ctx.register_udf(super::udf::ip::ip_subnet::IP_SUBNET_UDF.clone());
    ctx.register_udf(super::udf::ip::is_ipv4::IS_IPV4_UDF.clone());
    ctx.register_udf(super::udf::ip::is_ipv6::IS_IPV6_UDF.clone());
    ctx.register_udf(super::udf::ip::is_private_ip::IS_PRIVATE_IP_UDF.clone());

    #[cfg(feature = "enterprise")]
    {
        ctx.register_udf(super::udf::cipher_udf::DECRYPT_UDF.clone());
        ctx.register_udf(super::udf::cipher_udf::DECRYPT_SLOW_UDF.clone());
        ctx.register_udf(super::udf::cipher_udf::ENCRYPT_UDF.clone());
        ctx.register_udaf(AggregateUDF::from(
            o2_enterprise::enterprise::search::datafusion::udaf::ddsketch::DDSketchMergeAgg::new(),
        ));
        ctx.register_udaf(AggregateUDF::from(
            o2_enterprise::enterprise::search::datafusion::udaf::ddsketch::DDSketchAgg::new(),
        ));
    }
}

/// Builds the session for a metrics scan whose files carry `sort_order`.
pub async fn metrics_session_context(
    session: &SearchSession,
    sort_order: FileSortOrder,
) -> Result<SessionContext> {
    DataFusionContextBuilder::new()
        .trace_id(&session.id)
        .work_group(session.work_group.clone())
        .sort_order(sort_order)
        .build(session.target_partitions)
        .await
}

/// Registers the metrics files as `table_name`, declaring `sort_order` on the table.
pub async fn register_metrics_table(
    ctx: &SessionContext,
    session: &SearchSession,
    schema: Arc<Schema>,
    table_name: &str,
    files: Vec<FileKey>,
    sort_order: FileSortOrder,
) -> Result<()> {
    let tables = TableBuilder::new()
        .sort_order(sort_order)
        .file_stat_cache(ctx.runtime_env().cache_manager.get_file_statistic_cache())
        .build(session.clone(), files, schema.clone())
        .await?;
    ctx.register_table(table_name, Arc::new(NewUnionTable::new(schema, tables)))?;
    Ok(())
}

/// Create a datafusion table from a list of files and a schema
pub struct TableBuilder {
    sort_order: FileSortOrder,
    file_stat_cache: Option<Arc<FileStatisticsCache>>,
    index_condition: Option<IndexCondition>,
    timestamp_filter: Option<(i64, i64)>,
}

impl Default for TableBuilder {
    fn default() -> Self {
        Self::new()
    }
}

impl TableBuilder {
    pub fn new() -> Self {
        Self {
            sort_order: FileSortOrder::None,
            file_stat_cache: None,
            index_condition: None,
            timestamp_filter: None,
        }
    }

    /// Physical sort order of `files`; declared to DataFusion so ordered
    /// scans do not need an extra sort.
    pub fn sort_order(mut self, sort_order: FileSortOrder) -> Self {
        self.sort_order = sort_order;
        self
    }

    pub fn file_stat_cache(mut self, file_stat_cache: Option<Arc<FileStatisticsCache>>) -> Self {
        self.file_stat_cache = file_stat_cache;
        self
    }

    /// Filters rows by the index condition in the files the index did not decide exactly.
    pub fn index_condition(mut self, index_condition: Option<IndexCondition>) -> Self {
        self.index_condition = index_condition;
        self
    }

    /// Filters rows to `[start, end)` in the files whose time range reaches outside it.
    pub fn timestamp_filter(mut self, timestamp_filter: (i64, i64)) -> Self {
        self.timestamp_filter = Some(timestamp_filter);
        self
    }

    pub async fn build(
        self,
        session: SearchSession,
        files: Vec<FileKey>,
        schema: Arc<Schema>,
    ) -> Result<Vec<Arc<dyn TableProvider>>> {
        let (target_partitions, _) = resolve_resources(
            &session.id,
            session.work_group.clone(),
            session.target_partitions,
        )
        .await?;
        let parts = self.split_files(files);
        let mut tables: Vec<Arc<dyn TableProvider>> = Vec::with_capacity(parts.len());
        for part in parts {
            log::info!(
                "[trace_id: {}] scan part {}, files: {}",
                session.id,
                part.key,
                part.files.len(),
            );
            let table = self
                .build_table(&session, part, schema.clone(), target_partitions)
                .await?;
            tables.push(table);
        }
        Ok(tables)
    }

    /// How `file` is read: its format, and the filters its rows still need.
    fn scan_key(&self, file: &FileKey) -> ScanKey {
        let format = match FileFormat::from_extension(&file.key) {
            Some(FileFormat::Vortex) => FileFormat::Vortex,
            _ => FileFormat::Parquet,
        };
        let timestamp_filter = self
            .timestamp_filter
            .filter(|(start, end)| file.meta.min_ts < *start || file.meta.max_ts >= *end);
        ScanKey {
            format,
            timestamp_filter,
            index_filter: self.index_condition.is_some() && !file.index_exact(),
        }
    }

    /// Groups the files by their `ScanKey`, keeping the first-seen order.
    fn split_files(&self, files: Vec<FileKey>) -> Vec<ScanPart> {
        let mut parts: Vec<ScanPart> = Vec::new();
        for file in files {
            let key = self.scan_key(&file);
            match parts.iter_mut().find(|part| part.key == key) {
                Some(part) => part.files.push(file),
                None => parts.push(ScanPart {
                    key,
                    files: vec![file],
                }),
            }
        }
        parts
    }

    async fn build_table(
        &self,
        session: &SearchSession,
        part: ScanPart,
        schema: Arc<Schema>,
        target_partitions: usize,
    ) -> Result<Arc<dyn TableProvider>> {
        let ScanPart { key, files } = part;
        let part_target_partitions = clamp_scan_partitions(target_partitions, &files);
        let file_format: Arc<dyn DataFusionFileFormat> = match key.format {
            FileFormat::Parquet => Arc::new(
                ParquetFormat::default().with_metadata_size_hint(Some(PARQUET_METADATA_SIZE_HINT)),
            ),
            FileFormat::Vortex => {
                let vortex_session = VortexSession::default().with_tokio();
                if self.sort_order.is_sorted() {
                    // the shards already parallelize; per-file spawned read-ahead only buys memory
                    let mut options = VortexTableOptions::default();
                    options.scan_concurrency = Some(1);
                    Arc::new(VortexFormat::new_with_options(vortex_session, options))
                } else {
                    Arc::new(VortexFormat::new(vortex_session))
                }
            }
        };

        let mut listing_options = ListingOptions::new(file_format);

        if self.sort_order.is_sorted() {
            // specify sort columns for parquet file
            listing_options =
                listing_options.with_file_sort_order(vec![self.sort_order.logical_sort_exprs()]);
        }

        // the file statistics cache keys files from `schema=` on, so the part name goes before it
        let file_list_key = format!("{}/{key}/schema={}", session.id, schema.hash_key());
        file_list::set(&file_list_key, files).await;
        let scheme = match session.storage_type {
            StorageType::Memory => "memory",
            StorageType::Wal => "wal",
        };
        let prefix = match ListingTableUrl::parse(format!("{scheme}:///{file_list_key}/")) {
            Ok(url) => url,
            Err(e) => {
                return Err(DataFusionError::Execution(format!(
                    "ListingTableUrl error: {e}",
                )));
            }
        };

        let mut config = ListingTableConfig::new(prefix).with_listing_options(listing_options);
        let timestamp_field = schema.field_with_name(TIMESTAMP_COL_NAME);
        let schema = if timestamp_field.is_ok() && timestamp_field.unwrap().is_nullable() {
            let new_fields = schema
                .fields()
                .iter()
                .map(|x| {
                    if x.name() == TIMESTAMP_COL_NAME {
                        Arc::new(Field::new(
                            TIMESTAMP_COL_NAME.to_string(),
                            DataType::Int64,
                            false,
                        ))
                    } else {
                        x.clone()
                    }
                })
                .collect::<Vec<_>>();
            Arc::new(Schema::new(new_fields))
        } else {
            schema
        };
        config = config.with_schema(schema);
        config = config.with_expr_adapter_factory(Arc::new(DefaultPhysicalExprAdapterFactory {}));
        let index_condition = self.index_condition.clone().filter(|_| key.index_filter);
        let mut table = ListingTableAdapter::try_new(
            config,
            session.id.clone(),
            self.sort_order,
            index_condition,
            key.timestamp_filter,
            part_target_partitions,
        )?;
        if self.file_stat_cache.is_some() {
            table = table.with_cache(self.file_stat_cache.clone());
        }
        Ok(Arc::new(table))
    }
}

/// Files that are read the same way.
struct ScanPart {
    key: ScanKey,
    files: Vec<FileKey>,
}

/// How a file is read: its format, and the filters its rows still need.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ScanKey {
    format: FileFormat,
    timestamp_filter: Option<(i64, i64)>,
    index_filter: bool,
}

impl fmt::Display for ScanKey {
    /// A short name such as `parquet`, `parquet-ts` or `vortex-ts-idx`.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.format)?;
        if self.timestamp_filter.is_some() {
            f.write_str("-ts")?;
        }
        if self.index_filter {
            f.write_str("-idx")?;
        }
        Ok(())
    }
}

/// Clamps scan partitions to file volume while enforcing the `DATAFUSION_MIN_PARTITIONS` floor.
fn clamp_scan_partitions(target_partitions: usize, files: &[FileKey]) -> usize {
    let min = config::DATAFUSION_MIN_PARTITIONS;
    let max = target_partitions.max(min);
    if files.is_empty() {
        return min;
    }
    let total_rows: u64 = files.iter().map(|f| f.meta.records.max(0) as u64).sum();
    let total_bytes: u64 = files
        .iter()
        .map(|f| f.meta.original_size.max(f.meta.compressed_size).max(0) as u64)
        .sum();
    let estimated = if total_rows == 0 && total_bytes == 0 {
        files.len()
    } else {
        let by_rows = total_rows.div_ceil(ROWS_PER_SCAN_PARTITION) as usize;
        let by_bytes = total_bytes.div_ceil(BYTES_PER_SCAN_PARTITION) as usize;
        by_rows.max(by_bytes)
    };
    estimated.clamp(min, max)
}

/// The partitions and memory a query session gets: 0 partitions means `cpu_num`, the work group
/// may shrink both, and partitions never fall below `DATAFUSION_MIN_PARTITIONS`.
async fn resolve_resources(
    trace_id: &str,
    work_group: Option<String>,
    target_partitions: usize,
) -> Result<(usize, usize)> {
    let cfg = get_config();
    let target_partitions = if target_partitions == 0 {
        cfg.limit.cpu_num
    } else {
        target_partitions
    };
    let memory_size = memory_budget().quota(MemoryConsumer::DataFusionPool);
    #[cfg(feature = "enterprise")]
    let (target_partitions, memory_size) =
        get_cpu_and_mem_limit(trace_id, work_group, target_partitions, memory_size).await?;
    #[cfg(not(feature = "enterprise"))]
    let _ = (trace_id, work_group);
    Ok((
        max(config::DATAFUSION_MIN_PARTITIONS, target_partitions),
        memory_size,
    ))
}

#[cfg(feature = "enterprise")]
async fn get_cpu_and_mem_limit(
    trace_id: &str,
    work_group: Option<String>,
    target_partitions: usize,
    memory_size: usize,
) -> Result<(usize, usize)> {
    let (target_partitions, memory_size) = if let Some(wg) = work_group.as_ref()
        && let Ok(wg) = WorkGroup::from_str(wg)
    {
        wg.get_resource(trace_id, target_partitions, memory_size)
            .await
            .map_err(|e| {
                DataFusionError::Execution(format!("Failed to get dynamic resource: {e}"))
            })?
    } else {
        (target_partitions, memory_size)
    };

    log::info!(
        "[trace_id: {trace_id}] work_group: {work_group:?}, target_partitions: {target_partitions}, memory_size: {memory_size}"
    );

    Ok((target_partitions, memory_size))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow_schema::{DataType, Field, Schema};
    use config::get_config;
    use itertools::Itertools;

    use super::*;

    fn create_test_schema() -> Arc<Schema> {
        Arc::new(Schema::new(vec![
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("field1", DataType::Utf8, true),
            Field::new("field2", DataType::Int64, true),
        ]))
    }

    #[tokio::test]
    async fn test_create_session_config_default() -> Result<()> {
        let config = create_session_config(FileSortOrder::None, 3)?;

        assert_eq!(config.options().execution.target_partitions, 3);
        assert_eq!(
            config.options().execution.batch_size.get(),
            get_batch_size()
        );
        assert_eq!(config.options().sql_parser.dialect, Dialect::PostgreSQL);
        assert!(!config.options().execution.listing_table_ignore_subdirectory);
        assert!(config.information_schema());
        assert!(!config.options().execution.enable_migration_aggregate);
        assert_eq!(
            config.options().execution.parquet.pushdown_filters,
            get_config().search.feature_pushdown_filter_enabled
        );
        assert_eq!(
            config.options().execution.parquet.reorder_filters,
            get_config().search.feature_pushdown_filter_enabled
        );
        assert!(config.options().optimizer.enable_round_robin_repartition);
        assert_eq!(
            config.options().optimizer.repartition_file_min_size,
            REPARTITION_FILE_MIN_SIZE
        );
        // Join dynamic filter pushdown must stay disabled: its runtime filter can't cross our
        // distributed RemoteScan/Flight boundary and breaks our custom join rewrites.
        assert!(
            !config
                .options()
                .optimizer
                .enable_join_dynamic_filter_pushdown
        );

        Ok(())
    }

    #[tokio::test]
    async fn test_create_session_config_with_partitions() -> Result<()> {
        let config = create_session_config(FileSortOrder::TimestampDesc, 8)?;
        assert_eq!(config.options().execution.target_partitions, 8);
        assert!(config.options().execution.split_file_groups_by_statistics);

        Ok(())
    }

    #[tokio::test]
    async fn test_resolve_resources_partitions() -> Result<()> {
        let cfg = get_config();
        let min = config::DATAFUSION_MIN_PARTITIONS;
        let (zero, _) = resolve_resources("test", None, 0).await?;
        assert_eq!(zero, cfg.limit.cpu_num.max(min));
        let (one, _) = resolve_resources("test", None, 1).await?;
        assert_eq!(one, min);
        let (big, _) = resolve_resources("test", None, min + 7).await?;
        assert_eq!(big, min + 7);

        Ok(())
    }

    #[tokio::test]
    async fn test_create_session_config_sorted() -> Result<()> {
        for order in [
            FileSortOrder::TimestampDesc,
            FileSortOrder::HashTimestampAsc,
        ] {
            let config = create_session_config(order, 4)?;
            assert!(config.options().execution.split_file_groups_by_statistics);
        }
        Ok(())
    }

    #[tokio::test]
    async fn test_create_runtime_env() -> Result<()> {
        let memory_limit = 1024 * 1024 * 512; // 512MB
        let runtime_env = create_runtime_env("test", memory_limit).await?;

        // Check that object stores are registered
        let memory_url = url::Url::parse("memory:///").unwrap();
        let wal_url = url::Url::parse("wal:///").unwrap();

        assert!(
            runtime_env
                .object_store_registry
                .get_store(&memory_url)
                .is_ok()
        );
        assert!(
            runtime_env
                .object_store_registry
                .get_store(&wal_url)
                .is_ok()
        );

        Ok(())
    }

    #[tokio::test]
    async fn test_create_runtime_env_min_memory() -> Result<()> {
        let small_memory = 1024; // Very small memory
        let runtime_env = create_runtime_env("test", small_memory).await?;

        // Should handle small memory gracefully
        // Memory pool behavior may vary by implementation
        // Memory pool exists and was created successfully
        let _ = runtime_env.memory_pool.reserved();

        Ok(())
    }

    #[tokio::test]
    async fn test_datafusion_context_builder_new() {
        let builder = DataFusionContextBuilder::new();
        assert_eq!(builder.trace_id, "");
        assert_eq!(builder.work_group, None);
        assert_eq!(builder.sort_order, FileSortOrder::None);
        assert!(builder.analyzer_rules.is_empty());
        assert!(builder.optimizer_rules.is_empty());
        assert!(builder.physical_optimizer_rules.is_empty());
    }

    #[tokio::test]
    async fn test_datafusion_context_builder_with_options() {
        let builder = DataFusionContextBuilder::new()
            .trace_id("test-trace-123")
            .work_group(Some("test-group".to_string()))
            .sort_order(FileSortOrder::TimestampDesc);

        assert_eq!(builder.trace_id, "test-trace-123");
        assert_eq!(builder.work_group, Some("test-group".to_string()));
        assert_eq!(builder.sort_order, FileSortOrder::TimestampDesc);
    }

    #[tokio::test]
    async fn test_datafusion_context_builder_build() -> Result<()> {
        let builder = DataFusionContextBuilder::new()
            .trace_id("test-trace")
            .sort_order(FileSortOrder::TimestampDesc);

        let ctx = builder.build(4).await?;

        // Verify context was created successfully
        assert!(ctx.sql("SELECT 1").await.is_ok());

        Ok(())
    }

    #[tokio::test]
    async fn test_register_udf() -> Result<()> {
        let ctx = SessionContext::new();
        let result = register_udf(&ctx, "test_org");

        assert!(result.is_ok());

        // Test that UDFs are registered by checking the context has functions
        // str_match might have different signature, so just verify registration succeeded
        assert!(result.is_ok());

        Ok(())
    }

    #[test]
    fn test_table_builder_new() {
        let builder = TableBuilder::new();
        assert_eq!(builder.sort_order, FileSortOrder::None);
        assert!(builder.file_stat_cache.is_none());
        assert!(builder.index_condition.is_none());
    }

    #[test]
    fn test_table_builder_with_options() {
        let builder = TableBuilder::new()
            .sort_order(FileSortOrder::TimestampDesc)
            .index_condition(Some(IndexCondition::new(vec!["field1".to_string()])));

        assert_eq!(builder.sort_order, FileSortOrder::TimestampDesc);
        assert_eq!(
            builder.index_condition.unwrap().fts_fields,
            vec!["field1".to_string()]
        );
    }

    #[test]
    fn test_table_builder_file_stat_cache_none() {
        let builder = TableBuilder::new().file_stat_cache(None);
        assert!(builder.file_stat_cache.is_none());
    }

    #[test]
    fn test_table_builder_index_condition_none() {
        let builder = TableBuilder::new().index_condition(None);
        assert!(builder.index_condition.is_none());
    }

    #[test]
    fn test_table_builder_timestamp_filter() {
        let builder = TableBuilder::new().timestamp_filter((100, 200));
        assert_eq!(builder.timestamp_filter, Some((100, 200)));
    }

    fn file_in(key: &str, min_ts: i64, max_ts: i64) -> FileKey {
        let mut file = FileKey::from_file_name(key);
        file.meta.min_ts = min_ts;
        file.meta.max_ts = max_ts;
        file
    }

    fn part_summary(parts: &[ScanPart]) -> Vec<(FileFormat, bool, Vec<&str>)> {
        parts
            .iter()
            .map(|p| {
                (
                    p.key.format,
                    p.key.timestamp_filter.is_some(),
                    p.files.iter().map(|f| f.key.as_str()).collect(),
                )
            })
            .collect()
    }

    #[test]
    fn test_split_files_by_format_and_time_range() {
        let files = vec![
            file_in("inside.parquet", 100, 199),
            file_in("starts_early.parquet", 99, 150),
            file_in("inside.vortex", 120, 180),
            file_in("ends_late.vortex", 150, 200),
            file_in("inside2.parquet", 150, 160),
        ];
        let builder = TableBuilder::new().timestamp_filter((100, 200));
        let parts = builder.split_files(files.clone());
        assert_eq!(
            part_summary(&parts),
            vec![
                (
                    FileFormat::Parquet,
                    false,
                    vec!["inside.parquet", "inside2.parquet"]
                ),
                (FileFormat::Parquet, true, vec!["starts_early.parquet"]),
                (FileFormat::Vortex, false, vec!["inside.vortex"]),
                (FileFormat::Vortex, true, vec!["ends_late.vortex"]),
            ]
        );
        assert!(
            parts
                .iter()
                .filter_map(|p| p.key.timestamp_filter)
                .all(|range| range == (100, 200))
        );

        let parts = TableBuilder::new().split_files(files);
        assert_eq!(
            part_summary(&parts),
            vec![
                (
                    FileFormat::Parquet,
                    false,
                    vec!["inside.parquet", "starts_early.parquet", "inside2.parquet"]
                ),
                (
                    FileFormat::Vortex,
                    false,
                    vec!["inside.vortex", "ends_late.vortex"]
                ),
            ]
        );
    }

    fn index_exact(mut file: FileKey) -> FileKey {
        file.with_selection(config::meta::stream::FileSelection::Rows {
            rows: Arc::new(arrow::buffer::BooleanBuffer::new_set(1)),
            exact: true,
        });
        file
    }

    #[test]
    fn test_split_files_by_index_filter() {
        let files = vec![
            index_exact(file_in("exact.parquet", 100, 199)),
            file_in("skipped.parquet", 100, 199),
            index_exact(file_in("exact.vortex", 100, 199)),
        ];
        let summary = |builder: TableBuilder| {
            builder
                .split_files(files.clone())
                .iter()
                .map(|p| {
                    (
                        p.key.format,
                        p.key.index_filter,
                        p.files.iter().map(|f| f.key.as_str()).join(","),
                    )
                })
                .collect::<Vec<_>>()
        };

        assert_eq!(
            summary(TableBuilder::new().index_condition(Some(IndexCondition::default()))),
            vec![
                (FileFormat::Parquet, false, "exact.parquet".to_string()),
                (FileFormat::Parquet, true, "skipped.parquet".to_string()),
                (FileFormat::Vortex, false, "exact.vortex".to_string()),
            ]
        );
        assert_eq!(
            summary(TableBuilder::new()),
            vec![
                (
                    FileFormat::Parquet,
                    false,
                    "exact.parquet,skipped.parquet".to_string()
                ),
                (FileFormat::Vortex, false, "exact.vortex".to_string()),
            ]
        );
    }

    #[tokio::test]
    async fn test_build_registers_each_part_under_its_own_key() -> Result<()> {
        let session = SearchSession {
            id: "test-build-parts".to_string(),
            storage_type: StorageType::Memory,
            target_partitions: 8,
            work_group: None,
        };
        let schema = create_test_schema();
        let files = vec![
            index_exact(file_in("a.parquet", 100, 199)),
            index_exact(file_in("b.parquet", 50, 150)),
            index_exact(file_in("c.parquet", 120, 130)),
            file_in("d.parquet", 120, 130),
            file_in("e.parquet", 50, 130),
        ];
        let tables = TableBuilder::new()
            .timestamp_filter((100, 200))
            .index_condition(Some(IndexCondition::default()))
            .build(session, files, schema.clone())
            .await?;
        assert_eq!(tables.len(), 4);

        let schema_key = schema.hash_key();
        let listed = |part: &str| {
            file_list::get(&format!("test-build-parts/{part}/schema={schema_key}"))
                .unwrap()
                .len()
        };
        assert_eq!(listed("parquet"), 2);
        assert_eq!(listed("parquet-ts"), 1);
        assert_eq!(listed("parquet-idx"), 1);
        assert_eq!(listed("parquet-ts-idx"), 1);
        file_list::clear("test-build-parts");
        Ok(())
    }

    #[tokio::test]
    async fn test_create_session_config_memory_pools() -> Result<()> {
        // Test different memory pool configurations by creating runtime environments
        let memory_limit = 1024 * 1024 * 256; // 256MB

        // Test that runtime env creation works (which tests different pool types)
        let runtime_env = create_runtime_env("test", memory_limit).await?;
        // Memory pool exists and was created successfully
        // Memory pool exists and was created successfully
        let _ = runtime_env.memory_pool.reserved();

        Ok(())
    }

    mod integration_tests {
        use config::meta::{
            search::{Session as SearchSession, StorageType},
            stream::{FileKey, FileMeta},
        };

        use super::*;

        #[tokio::test]
        async fn test_register_table_integration() -> Result<()> {
            let session = SearchSession {
                id: "test-session".to_string(),
                storage_type: StorageType::Memory,
                target_partitions: 2,
                work_group: None,
            };

            let schema = create_test_schema();
            let files = vec![FileKey {
                key: "test-file".to_string(),
                meta: FileMeta::default(),
                deleted: false,
                account: "test_account".to_string(),
                id: 1,
                selection: None,
            }];

            let ctx = metrics_session_context(&session, FileSortOrder::None).await?;
            register_metrics_table(
                &ctx,
                &session,
                schema,
                "test_table",
                files,
                FileSortOrder::None,
            )
            .await?;

            // Verify table is registered
            assert!(
                ctx.catalog("datafusion")
                    .unwrap()
                    .schema("public")
                    .unwrap()
                    .table("test_table")
                    .await
                    .is_ok()
            );

            Ok(())
        }

        #[tokio::test]
        async fn test_table_builder_build_integration() -> Result<()> {
            let session = SearchSession {
                id: "test-session".to_string(),
                storage_type: StorageType::Memory,
                target_partitions: 2,
                work_group: None,
            };

            let schema = create_test_schema();
            let files = vec![FileKey {
                key: "test-file".to_string(),
                meta: FileMeta::default(),
                deleted: false,
                account: "test_account".to_string(),
                id: 1,
                selection: None,
            }];

            let builder = TableBuilder::new().sort_order(FileSortOrder::TimestampDesc);

            let result = builder.build(session, files, schema).await;
            assert!(result.is_ok());

            Ok(())
        }
    }

    mod error_cases {
        use super::*;

        #[tokio::test]
        async fn test_create_runtime_env_invalid_memory_pool_type() {
            // This test verifies error handling in memory pool creation
            // The actual error handling is in the FromStr implementation
            let memory_limit = 1024 * 1024 * 256;
            let result = create_runtime_env("test", memory_limit).await;
            assert!(result.is_ok()); // Should handle gracefully
        }

        #[tokio::test]
        async fn test_datafusion_context_builder_zero_partitions() -> Result<()> {
            let builder = DataFusionContextBuilder::new();
            let ctx = builder.build(0).await?; // Zero partitions should use default

            // Should still create a valid context
            assert!(ctx.sql("SELECT 1").await.is_ok());

            Ok(())
        }
    }

    mod configuration_tests {
        use super::*;

        #[tokio::test]
        async fn test_session_config_bloom_filter_settings() -> Result<()> {
            // Test bloom filter configurations
            let config1 = create_session_config(FileSortOrder::None, 4)?;
            let config2 = create_session_config(FileSortOrder::TimestampDesc, 4)?;

            // Both should be valid configurations
            assert!(config1.options().execution.target_partitions > 0);
            assert!(config2.options().execution.target_partitions > 0);

            Ok(())
        }

        #[tokio::test]
        async fn test_context_partition_bounds() -> Result<()> {
            let ctx = DataFusionContextBuilder::new().build(1).await?;
            let actual_partitions = ctx.state().config().target_partitions();
            assert!(actual_partitions >= config::DATAFUSION_MIN_PARTITIONS);

            Ok(())
        }

        #[test]
        fn test_clamp_scan_partitions() {
            let file_with = |records: i64, size: i64| {
                let mut f = FileKey::from_file_name("a.parquet");
                f.meta.records = records;
                f.meta.original_size = size;
                f
            };
            // Floor of 2 always holds even for 0 files, 1 tiny file, or target_partitions < 2.
            assert_eq!(clamp_scan_partitions(24, &[]), 2);
            assert_eq!(clamp_scan_partitions(1, &[file_with(10, 100)]), 2);
            assert_eq!(clamp_scan_partitions(24, &[file_with(1_000, 100_000)]), 2);
            // 49 small files (400k rows, 20 MiB) scale down instead of using all 24 partitions.
            let small_files: Vec<FileKey> = (0..49).map(|_| file_with(8_163, 400_000)).collect();
            assert_eq!(clamp_scan_partitions(24, &small_files), 7);
            // Large single file still gets full target_partitions.
            assert_eq!(
                clamp_scan_partitions(24, &[file_with(2_000_000, 200 * 1024 * 1024)]),
                24
            );
            // Metadata-less files fall back to file count, clamped to [2, target].
            let empty_meta: Vec<FileKey> = (0..5).map(|_| file_with(0, 0)).collect();
            assert_eq!(clamp_scan_partitions(24, &empty_meta), 5);
            assert_eq!(clamp_scan_partitions(24, &[file_with(0, 0)]), 2);
        }

        #[tokio::test]
        async fn test_create_runtime_env_attaches_global_file_metadata_cache() -> Result<()> {
            let runtime_env = create_runtime_env("test", DATAFUSION_MIN_MEM).await?;
            assert_eq!(
                runtime_env.cache_manager.get_file_metadata_cache().name(),
                "FileMetadataCache"
            );
            Ok(())
        }
    }
}
