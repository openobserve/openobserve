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

//! Compares what a follower returns, with the index deciding rows and aggregates, to a plain
//! scan of the same rows.

use std::sync::Arc;

use ::datafusion::{
    common::{
        Result, TableReference,
        tree_node::{Transformed, TransformedResult, TreeNode, TreeNodeRecursion},
    },
    config::ConfigOptions,
    datasource::{MemTable, TableProvider},
    error::DataFusionError,
    execution::{SendableRecordBatchStream, SessionStateBuilder, TaskContext},
    physical_optimizer::PhysicalOptimizerRule,
    physical_plan::{
        DisplayAs, DisplayFormatType, ExecutionPlan, ExecutionPlanProperties, PhysicalExpr,
        PlanProperties, collect,
    },
    prelude::SessionContext,
};
use arrow::{
    array::{ArrayRef, Int64Array, RecordBatch, StringArray},
    compute::concat_batches,
    util::display::{ArrayFormatter, FormatOptions},
};
use config::meta::{
    inverted_index::IndexOptimizeMode,
    search::ScanStats,
    stream::{FileKey, FileMeta, StreamType},
};
use hashbrown::HashMap;
use parquet::{arrow::ArrowWriter, file::properties::WriterProperties};
use proto::cluster_rpc::IndexInfo;
use tantivy_utils::index_builder::{TantivyIndexOptions, create_tantivy_index};

use super::{
    index::apply_index_rules,
    plan::{apply_pushdown_rules, replace_table_scan},
    scan::{PrecomputedAggregates, StreamSearchSettings},
};
use crate::{
    datafusion::{
        datasource::{empty_table::NewEmptyTable, memtable::NewMemTable},
        distributed::remote_scan::{node::RemoteScanNodes, remote_scan_exec::RemoteScanExec},
        exec::{DataFusionContextBuilder, register_builtin_udfs},
        optimizer::rewrite_histogram::RewriteHistogram,
        physical_optimizer::{
            index_optimizer::LeaderIndexOptimizerRule,
            remote_scan::{RemoteScanRewriter, remote_scan_to_top_if_needed},
        },
        request::{FlightSearchRequest, PartitionRequest},
        sort_order::FileSortOrder,
    },
    grpc::{QueryParams, storage},
    tantivy::aggregate::prepare_aggregate,
};

const STREAM: &str = "index_answers";
const TIME_RANGE: (i64, i64) = (1757401694060000, 1757402594060000);
const ROWS: usize = 60;
/// The stored files that differ in more than their rows.
const UNINDEXED: usize = 5;
const WITHOUT_AGENT: usize = 8;

/// The places one query reads its rows from.
struct Source {
    name: &'static str,
    files: Vec<FileKey>,
    wal: Vec<RecordBatch>,
    /// Every row of `files` and `wal`.
    rows: Vec<RecordBatch>,
}

struct Answer {
    /// The rows, or one row with the error.
    rows: Vec<String>,
    /// What the leader told the follower to read from the index.
    leader_mode: Option<IndexOptimizeMode>,
    /// Files the index answered, and files it left to the scan, for an aggregate it may answer.
    answered: usize,
    fallback: usize,
}

/// Runs the follower's plan in the place of the leader's `RemoteScanExec`, which keeps what the
/// leader knew about the rows before the follower changed its plan.
#[derive(Debug)]
struct FollowerScan {
    plan: Arc<dyn ExecutionPlan>,
    properties: Arc<PlanProperties>,
}

impl DisplayAs for FollowerScan {
    fn fmt_as(&self, _: DisplayFormatType, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(f, "FollowerScan")
    }
}

impl ExecutionPlan for FollowerScan {
    fn apply_expressions(
        &self,
        _: &mut dyn FnMut(&Arc<dyn PhysicalExpr>) -> Result<TreeNodeRecursion>,
    ) -> Result<TreeNodeRecursion> {
        Ok(TreeNodeRecursion::Continue)
    }

    fn name(&self) -> &str {
        "FollowerScan"
    }

    fn properties(&self) -> &Arc<PlanProperties> {
        &self.properties
    }

    fn children(&self) -> Vec<&Arc<dyn ExecutionPlan>> {
        vec![]
    }

    fn with_new_children(
        self: Arc<Self>,
        _: Vec<Arc<dyn ExecutionPlan>>,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        Ok(self)
    }

    fn execute(
        &self,
        partition: usize,
        context: Arc<TaskContext>,
    ) -> Result<SendableRecordBatchStream> {
        self.plan.execute(partition, context)
    }
}

async fn context(table: Arc<dyn TableProvider>) -> SessionContext {
    let ctx = DataFusionContextBuilder::new().build(4).await.unwrap();
    let histogram = RewriteHistogram::new(TIME_RANGE.0, TIME_RANGE.1, 60, None);
    let state = SessionStateBuilder::new_from_existing(ctx.state())
        .with_optimizer_rule(Arc::new(histogram))
        .build();
    let ctx = SessionContext::new_with_state(state);
    register_builtin_udfs(&ctx);
    ctx.register_table("default", table).unwrap();
    ctx
}

/// The `part`-th batch, newest row first like a stored file.
fn batch(part: usize, agents: &[Option<&str>], users: &[Option<&str>]) -> RecordBatch {
    let rows = (0..ROWS).rev();
    let timestamps = rows
        .clone()
        .map(|row| TIME_RANGE.0 + ((part * ROWS + row) as i64 + 1) * 1_000_000);
    let agent = rows.clone().map(|row| agents[row % agents.len()]);
    let user = rows.clone().map(|row| users[row % users.len()]);
    // 10 is the third number, but the second one in text order
    let tokens = rows.map(|row| users[row % users.len()].map(|_| [1i64, 2, 10, 30][row % 4]));
    RecordBatch::try_from_iter_with_nullable([
        (
            "_timestamp",
            Arc::new(Int64Array::from_iter_values(timestamps)) as ArrayRef,
            false,
        ),
        (
            "agent",
            Arc::new(StringArray::from_iter(agent)) as ArrayRef,
            true,
        ),
        (
            "user_id",
            Arc::new(StringArray::from_iter(user)) as ArrayRef,
            true,
        ),
        (
            "tokens",
            Arc::new(Int64Array::from_iter(tokens)) as ArrayRef,
            true,
        ),
    ])
    .unwrap()
}

async fn store(org: &str, name: &str, batch: &RecordBatch, index_fields: &[String]) -> FileKey {
    let mut parquet = Vec::new();
    // a longer file gets several row groups, whose index segments are merged
    let properties = WriterProperties::builder().set_max_row_group_row_count(Some(ROWS));
    let properties = Some(properties.build());
    let mut writer = ArrowWriter::try_new(&mut parquet, batch.schema(), properties).unwrap();
    writer.write(batch).unwrap();
    writer.close().unwrap();
    let parquet = bytes::Bytes::from(parquet);
    let key = format!("files/{org}/traces/{STREAM}/2025/09/09/07/{name}.parquet");
    let account = infra::storage::get_account(org, &key).unwrap_or_default();
    infra::storage::put(&account, &key, parquet.clone())
        .await
        .unwrap();
    let compressed_size = parquet.len() as i64;
    let mut index_size = 0;
    if !index_fields.is_empty() {
        let options = TantivyIndexOptions {
            caller: "test",
            org_id: org,
            data_file_name: &key,
            storage_tier: Default::default(),
        };
        index_size = create_tantivy_index(options, &[], index_fields, batch.schema(), parquet)
            .await
            .unwrap();
    }
    let timestamps = batch["_timestamp"]
        .as_any()
        .downcast_ref::<Int64Array>()
        .unwrap();
    FileKey {
        key,
        account,
        meta: FileMeta {
            min_ts: timestamps.value(batch.num_rows() - 1),
            max_ts: timestamps.value(0),
            records: batch.num_rows() as i64,
            original_size: compressed_size,
            compressed_size,
            index_size: index_size as i64,
            ..Default::default()
        },
        ..Default::default()
    }
}

async fn plan(ctx: &SessionContext, sql: &str) -> Arc<dyn ExecutionPlan> {
    let frame = ctx.sql(sql).await.unwrap();
    frame.create_physical_plan().await.unwrap()
}

async fn sorted_rows(plan: Arc<dyn ExecutionPlan>, ctx: &SessionContext) -> Result<Vec<String>> {
    let batches = collect(plan, ctx.task_ctx()).await?;
    let options = FormatOptions::default().with_null("NULL");
    let mut rows = Vec::new();
    for batch in &batches {
        let columns: Vec<_> = batch
            .columns()
            .iter()
            .map(|column| ArrayFormatter::try_new(column.as_ref(), &options).unwrap())
            .collect();
        rows.extend((0..batch.num_rows()).map(|row| {
            let cells: Vec<_> = columns
                .iter()
                .map(|column| format!("<{}>", column.value(row)))
                .collect();
            cells.join(" ")
        }));
    }
    rows.sort();
    Ok(rows)
}

/// Lists a failed query with the wrong ones, instead of hiding the queries after it.
fn as_row(error: DataFusionError) -> Vec<String> {
    vec![error.to_string()]
}

/// Runs the follower's steps on `plan`, and counts the files an index aggregate did and did not
/// answer.
async fn follower_plan(
    org: &str,
    ctx: &SessionContext,
    plan: Arc<dyn ExecutionPlan>,
    source: &Source,
    settings: &StreamSearchSettings,
    leader_mode: Option<IndexOptimizeMode>,
) -> (Arc<dyn ExecutionPlan>, usize, usize) {
    let index_info = IndexInfo {
        use_index: true,
        index_optimize_mode: leader_mode.map(Into::into),
        ..Default::default()
    };
    let schema = source.rows[0].schema();
    let (plan, index) = apply_index_rules(
        plan,
        ctx,
        &schema,
        StreamType::Traces,
        TIME_RANGE,
        settings,
        &index_info,
    )
    .unwrap();
    let query = Arc::new(QueryParams {
        trace_id: format!("{org}_{}", rand::random::<u64>()),
        org_id: org.to_string(),
        stream: TableReference::from("default"),
        stream_type: StreamType::Traces,
        stream_name: STREAM.to_string(),
        time_range: TIME_RANGE,
        work_group: None,
    });

    let mut files = source.files.clone();
    let mut aggregates = PrecomputedAggregates::default();
    let (mut answered, mut fallback) = (0, 0);
    if let Some(mode) = index.aggregate_mode().filter(|_| !files.is_empty()) {
        let condition = index.condition.clone();
        let prepared = prepare_aggregate(query.clone(), files, condition, mode.clone()).await;
        files = prepared.fallback_files;
        fallback = files.len();
        answered = source.files.len() - fallback;
        aggregates.index_aggregate = prepared.answered;
    }
    let (mut tables, ..) = storage::search(
        query.clone(),
        schema.clone(),
        &files,
        FileSortOrder::None,
        None,
        index.scan_condition(),
        vec![],
        index.scan_mode(),
    )
    .await
    .unwrap();
    if !source.wal.is_empty() {
        let wal = NewMemTable::try_new(
            schema,
            vec![source.wal.clone()],
            HashMap::new(),
            FileSortOrder::None,
            index.scan_condition(),
            TIME_RANGE,
        );
        tables.push(Arc::new(wal.unwrap()));
    }

    let request = FlightSearchRequest {
        query_identifier: Default::default(),
        search_info: Default::default(),
        index_info,
        super_cluster_info: Default::default(),
        raw_streams: vec![],
    };
    let redaction = &settings.redaction;
    let plan = replace_table_scan(&query, &request, ctx, plan, tables, redaction)
        .await
        .unwrap();
    let mut stats = ScanStats::new();
    let plan = apply_pushdown_rules(
        &query.trace_id,
        ctx,
        plan,
        redaction,
        aggregates,
        &mut stats,
    )
    .unwrap();
    (plan, answered, fallback)
}

/// Runs the whole plan on the follower, or splits it between a leader and the follower.
async fn answer(
    org: &str,
    ctx: &SessionContext,
    sql: &str,
    source: &Source,
    settings: &StreamSearchSettings,
    split: bool,
) -> Answer {
    let whole = plan(ctx, sql).await;
    if !split {
        let (plan, answered, fallback) =
            follower_plan(org, ctx, whole, source, settings, None).await;
        return Answer {
            rows: sorted_rows(plan, ctx).await.unwrap_or_else(as_row),
            leader_mode: None,
            answered,
            fallback,
        };
    }

    let nodes = Arc::new(RemoteScanNodes::new(
        PartitionRequest::default(),
        vec![],
        HashMap::new(),
        HashMap::new(),
        false,
        opentelemetry::Context::new(),
    ));
    let mut rewriter = RemoteScanRewriter::new(nodes.clone());
    let leader = whole.rewrite(&mut rewriter).data().unwrap();
    let leader = remote_scan_to_top_if_needed(leader, nodes).unwrap();
    let index_fields = settings.index_fields.iter().cloned().collect();
    let rule = LeaderIndexOptimizerRule::new([("default".into(), index_fields)].into());
    let leader = rule.optimize(leader, &ConfigOptions::default()).unwrap();
    let mut remote = None;
    leader
        .apply(|node| {
            let Some(scan) = node.downcast_ref::<RemoteScanExec>() else {
                return Ok(TreeNodeRecursion::Continue);
            };
            remote = Some((Arc::clone(node.children()[0]), scan.index_optimize_mode()));
            Ok(TreeNodeRecursion::Stop)
        })
        .unwrap();
    let (fragment, leader_mode) = remote.unwrap();
    let mode = leader_mode.clone();
    let (follower, answered, fallback) =
        follower_plan(org, ctx, fragment, source, settings, mode).await;
    let plan = leader
        .transform_up(|node| {
            let Some(scan) = node.downcast_ref::<RemoteScanExec>() else {
                return Ok(Transformed::no(node));
            };
            let partitioning = follower.output_partitioning().clone();
            let properties = scan.properties().as_ref().clone();
            Ok(Transformed::yes(Arc::new(FollowerScan {
                properties: Arc::new(properties.with_partitioning(partitioning)),
                plan: Arc::clone(&follower),
            }) as _))
        })
        .data()
        .unwrap();
    Answer {
        rows: sorted_rows(plan, ctx).await.unwrap_or_else(as_row),
        leader_mode,
        answered,
        fallback,
    }
}

fn filtered_queries() -> Vec<String> {
    let filters = [
        "",
        "WHERE agent = 'x'",
        "WHERE agent = ''",
        "WHERE agent != 'x'",
        "WHERE agent != ''",
        "WHERE agent IN ('x', 'y')",
        "WHERE agent IN ('x', '')",
        "WHERE agent NOT IN ('x', 'y')",
        "WHERE agent NOT IN ('x', '')",
        "WHERE agent IS NULL",
        "WHERE agent IS NOT NULL",
        "WHERE str_match(agent, 'x')",
        "WHERE NOT str_match(agent, 'x')",
        "WHERE NOT (agent = 'x' OR user_id = 'u1')",
        "WHERE agent != 'x' AND user_id = 'u1'",
        "WHERE agent != '' AND user_id = 'u1' OR agent = 'y'",
        "WHERE tokens = 1",
        "WHERE tokens != 1",
        "WHERE CAST(tokens AS VARCHAR) = '1'",
        "WHERE str_match(CAST(tokens AS VARCHAR), '1')",
    ];
    let mut queries = Vec::new();
    for filter in filters {
        queries.push(format!("SELECT count(*) FROM default {filter}"));
        queries.push(format!(
            "SELECT histogram(_timestamp) AS ts, count(*) AS cnt FROM default {filter} GROUP BY ts"
        ));
        for order in ["DESC", "ASC"] {
            queries.push(format!(
                "SELECT _timestamp, agent, user_id FROM default {filter} \
                 ORDER BY _timestamp {order} LIMIT 7"
            ));
        }
        queries.push(format!(
            "SELECT _timestamp, agent, user_id, tokens FROM default {filter}"
        ));
        for field in ["agent", "tokens"] {
            queries.push(format!(
                "SELECT histogram(_timestamp) AS ts, {field}, count(*) AS cnt \
                 FROM default {filter} GROUP BY ts, {field}"
            ));
            queries.push(format!(
                "SELECT {field}, count(*) AS cnt FROM default {filter} \
                 GROUP BY {field} ORDER BY cnt DESC, {field} ASC LIMIT 3"
            ));
            queries.push(format!(
                "SELECT {field} FROM default {filter} GROUP BY {field} ORDER BY {field} LIMIT 2"
            ));
        }
    }
    queries
}

/// Queries whose indexed filter reads the result of a window, a limit or an aggregate.
fn outer_filter_queries() -> Vec<String> {
    let mut queries = Vec::new();
    for filter in ["agent = 'x'", "agent != 'x'", "agent IN ('x', 'y')"] {
        for rank in ["row_number", "rank"] {
            queries.push(format!(
                "SELECT user_id, ts FROM (\
                   SELECT user_id, agent, _timestamp AS ts, \
                     {rank}() OVER (PARTITION BY user_id ORDER BY _timestamp DESC) AS rn \
                   FROM default\
                 ) WHERE rn = 1 AND {filter}"
            ));
        }
        queries.push(format!(
            "SELECT count(*) FROM (\
               SELECT agent FROM default ORDER BY _timestamp DESC LIMIT 20\
             ) WHERE {filter}"
        ));
        queries.push(format!(
            "SELECT user_id, agent FROM (\
               SELECT user_id, max(agent) AS agent FROM default GROUP BY user_id\
             ) WHERE {filter}"
        ));
    }
    // a filter on the partition key can still run below the window
    queries.push(
        "SELECT user_id, ts FROM (\
           SELECT user_id, _timestamp AS ts, \
             row_number() OVER (PARTITION BY user_id ORDER BY _timestamp DESC) AS rn \
           FROM default\
         ) WHERE rn = 1 AND user_id = 'u1'"
            .to_string(),
    );
    queries
}

/// Whether the index alone can answer this count or histogram of files without NULL and `""`.
fn is_index_aggregate(sql: &str) -> bool {
    let counts = sql.starts_with("SELECT count(*) FROM default")
        || sql.starts_with("SELECT histogram(_timestamp) AS ts, count(*) AS cnt FROM default");
    // the index can't answer every filter of these two kinds
    counts && !sql.contains(" IS ") && !sql.contains("CAST")
}

/// Queries whose own OFFSET skips rows after the index applied a limit.
fn offset_queries() -> Vec<String> {
    let filters = ["", "WHERE agent = 'x'", "WHERE agent != 'x'"];
    let queries = filters.map(|filter| {
        [
            format!("SELECT _timestamp, agent FROM default {filter} ORDER BY _timestamp DESC"),
            format!(
                "SELECT agent, count(*) AS cnt FROM default {filter} \
                 GROUP BY agent ORDER BY cnt DESC, agent ASC"
            ),
            format!("SELECT agent FROM default {filter} GROUP BY agent ORDER BY agent"),
        ]
        .map(|sql| format!("{sql} LIMIT 2 OFFSET 1"))
    });
    queries.concat()
}

/// Queries that group or sort by a computed column with the name of a stored one.
fn computed_column_queries() -> Vec<String> {
    let mut queries = vec![
        "SELECT _timestamp, agent FROM (SELECT -_timestamp AS _timestamp, agent FROM default) \
         ORDER BY _timestamp DESC LIMIT 7"
            .to_string(),
    ];
    for (field, expr) in [("agent", "user_id"), ("tokens", "tokens / 10")] {
        let rows = format!("(SELECT _timestamp, {expr} AS {field} FROM default)");
        queries.push(format!(
            "SELECT {field}, count(*) AS cnt FROM {rows} \
             GROUP BY {field} ORDER BY cnt DESC, {field} ASC LIMIT 3"
        ));
        queries.push(format!(
            "SELECT {field} FROM {rows} GROUP BY {field} ORDER BY {field} LIMIT 10"
        ));
        queries.push(format!(
            "SELECT histogram(_timestamp) AS ts, {field}, count(*) AS cnt FROM {rows} \
             GROUP BY ts, {field}"
        ));
    }
    queries
}

#[tokio::test]
async fn test_index_answers_match_the_rows() {
    let org = format!("index_answers_{}", rand::random::<u32>());
    // in a task of its own, a failed check does not leave its files behind
    let checked = tokio::spawn(check_answers(org.clone())).await;
    let deleted = infra::storage::del_org_prefix_strict(&org, &format!("files/{org}/")).await;
    checked.unwrap();
    assert!(deleted.unwrap() > 0);
}

async fn check_answers(org: String) {
    infra::db::create_table().await.unwrap();
    let index_fields = ["agent", "user_id", "tokens"].map(String::from).to_vec();
    let settings = StreamSearchSettings {
        stream_type: StreamType::Traces,
        index_fields: index_fields.clone(),
        ..Default::default()
    };

    let users = [Some("u1"), Some("u2"), Some("u3"), Some("u4"), Some("u5")];
    let sparse_users = [Some("u1"), Some("u2"), Some(""), Some("u3"), None];
    let full = [Some("x"), Some("x"), Some("y"), Some("z")];
    let mixed = [Some("x"), Some("y"), Some("y"), Some(""), None, None, None];
    // the index drops a value this long, and nothing marks the row that lost it
    let long = format!("x{}", "l".repeat(u16::MAX as usize));
    let mut oversized = full.repeat(ROWS / full.len());
    oversized[7] = Some(long.as_str());
    let batches = [
        batch(0, &full, &users),
        batch(1, &full, &users),
        batch(2, &mixed, &sparse_users),
        batch(3, &[Some("x"), None, None], &users),
        batch(4, &[Some("x"), Some("")], &users),
        batch(5, &mixed, &sparse_users),
        batch(6, &oversized, &users),
        batch(7, &[None], &users),
        batch(8, &[None], &users),
        concat_batches(
            &batch(0, &full, &users).schema(),
            &[batch(10, &full, &users), batch(9, &mixed, &sparse_users)],
        )
        .unwrap(),
        batch(11, &mixed, &sparse_users),
    ];
    let (wal_batch, stored_batches) = batches.split_last().unwrap();
    let mut files = Vec::new();
    for (part, batch) in stored_batches.iter().enumerate() {
        let index_fields: &[String] = if part == UNINDEXED {
            &[]
        } else {
            index_fields.as_slice()
        };
        let stored = if part == WITHOUT_AGENT {
            batch.project(&[0, 2, 3]).unwrap()
        } else {
            batch.clone()
        };
        files.push(store(&org, &format!("part{part}"), &stored, index_fields).await);
    }
    let source = |name, stored: std::ops::Range<usize>, wal: bool| {
        let wal = if wal { vec![wal_batch.clone()] } else { vec![] };
        Source {
            name,
            files: files[stored.clone()].to_vec(),
            rows: [&stored_batches[stored], wal.as_slice()].concat(),
            wal,
        }
    };
    let sources = [
        source("indexed, no NULL", 0..2, false),
        source("indexed, NULL and empty", 2..3, false),
        source("indexed, NULL only", 3..4, false),
        source("indexed, empty only", 4..5, false),
        source("unindexed", 5..6, false),
        source("indexed, oversized value", 6..7, false),
        source("indexed, all NULL", 7..8, false),
        source("written before the field existed", 8..9, false),
        source("compacted", 9..10, false),
        source("WAL", 0..0, true),
        source("all", 0..10, true),
    ];

    let schema = batches[0].schema();
    let empty = NewEmptyTable::new("default", schema.clone()).with_partitions(4);
    let ctx = context(Arc::new(empty)).await;
    let queries = [
        filtered_queries(),
        outer_filter_queries(),
        offset_queries(),
        computed_column_queries(),
    ]
    .concat();
    let mut wrong = Vec::new();
    for source in &sources {
        let partitions = source.rows.iter().map(|batch| vec![batch.clone()]);
        let rows = MemTable::try_new(schema.clone(), partitions.collect()).unwrap();
        let rows_ctx = context(Arc::new(rows)).await;
        let mut answered = 0;
        for sql in &queries {
            let expected = sorted_rows(plan(&rows_ctx, sql).await, &rows_ctx)
                .await
                .unwrap();
            // where the plan is split does not depend on the files, so one source covers it
            let splits: &[bool] = if source.name == "all" {
                &[false, true]
            } else {
                &[false]
            };
            for &split in splits {
                let answer = answer(&org, &ctx, sql, source, &settings, split).await;
                answered += answer.answered;
                let name = source.name;
                if answer.rows != expected {
                    wrong.push(format!(
                        "{name}, split {split}: {sql}\n  index: {:?}\n  rows:  {expected:?}",
                        answer.rows
                    ));
                }
                // without NULL and `""`, or when a filter drops both, the index still answers
                let drops_null = sql.contains("agent != ''") || sql.contains("NOT IN ('x', '')");
                let reads_only_agent = name == "indexed, NULL and empty" && !sql.contains("tokens");
                if name == "indexed, no NULL" || drops_null && reads_only_agent {
                    assert_eq!(answer.fallback, 0, "{sql}");
                    if !split && is_index_aggregate(sql) {
                        assert_eq!(answer.answered, source.files.len(), "{sql}");
                    }
                }
            }
        }
        let has_index = source.files.iter().any(|file| file.meta.index_size > 0);
        assert_eq!(answered > 0, has_index, "{}", source.name);
    }
    assert!(
        wrong.is_empty(),
        "{} wrong:\n{}",
        wrong.len(),
        wrong.join("\n").replace(&long, "<long>")
    );
    let all = sources.last().unwrap();
    assert_leader_modes(&org, &ctx, all, &settings).await;
}

/// Checks what the leader asks for in a split plan, and how many files the index then answers.
async fn assert_leader_modes(
    org: &str,
    ctx: &SessionContext,
    all: &Source,
    settings: &StreamSearchSettings,
) {
    let top = Some(IndexOptimizeMode::SimpleTopN(
        vec!["agent".into()],
        3,
        false,
    ));
    let distinct = Some(IndexOptimizeMode::SimpleDistinct("agent".into(), 2, true));
    let top_of = |rows: &str| {
        format!(
            "SELECT agent, count(*) AS cnt FROM {rows} GROUP BY agent ORDER BY cnt DESC LIMIT 3"
        )
    };
    let first_of = |field: &str, filter: &str| {
        format!("SELECT {field} FROM default {filter} GROUP BY {field} ORDER BY {field} LIMIT 2")
    };
    // only two files have neither NULL nor `""`; three never answer for the agent, being
    // unindexed, partly indexed, or older than the field
    let cases = [
        (top_of("default"), top.clone(), (2, 8)),
        (top_of("default WHERE agent != ''"), top, (7, 3)),
        (first_of("agent", ""), distinct.clone(), (2, 8)),
        (
            first_of("agent", "WHERE str_match(agent, 'x')"),
            distinct,
            (7, 3),
        ),
        (first_of("tokens", ""), None, (0, 0)),
        (
            top_of("(SELECT user_id AS agent FROM default)"),
            None,
            (0, 0),
        ),
        // the follower finds a count without the leader
        (
            "SELECT count(*) FROM default WHERE agent = 'x'".to_string(),
            None,
            (7, 3),
        ),
    ];
    for (sql, mode, files) in cases {
        let answer = answer(org, ctx, &sql, all, settings, true).await;
        assert_eq!(answer.leader_mode, mode, "{sql}");
        assert_eq!((answer.answered, answer.fallback), files, "{sql}");
    }
}
