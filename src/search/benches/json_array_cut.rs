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

//! Cost of cutting LLM prompts at the scan: `json_array_find` against the same cut in SQL
//! that OpenObserve runs as is, and against the uncut per-trace prompt of the session queries.

use std::{
    fmt,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering::Relaxed},
    },
};

use criterion::{Criterion, Throughput, criterion_group, criterion_main};
use datafusion::{
    arrow::{
        array::{Array, Int64Array, RecordBatch, StringArray, StringViewArray},
        compute::cast,
        datatypes::{DataType, Field, Schema},
    },
    datasource::MemTable,
    error::Result,
    execution::{
        memory_pool::{MemoryPool, MemoryReservation},
        runtime_env::RuntimeEnvBuilder,
    },
    prelude::{SessionConfig, SessionContext},
};
use search::datafusion::exec::register_builtin_udfs;
use serde_json::{Value, json};
use tokio::runtime::Runtime;

const ROWS: usize = 256;
const TRACES: usize = 128;
/// LLM spans of a trace; each one's prompt carries the conversation of those before it.
const LLM_SPANS: usize = 4;
const IS_USER: &str = "lower(json_get_str(e, 'role')) IN ('user', 'human')";
const PRESENT: &str = "p IS NOT NULL AND p != ''";
const FIRST_SPAN: &str = "ORDER BY start_time ASC, span_id ASC";
const USER_ROLES: &str = "array['user', 'human']";

/// Tracks the peak of the memory the operators reserve; the arrays they emit are not counted.
#[derive(Debug, Default)]
struct PeakPool {
    reserved: AtomicUsize,
    peak: AtomicUsize,
}

impl PeakPool {
    fn reset(&self) {
        self.peak.store(self.reserved.load(Relaxed), Relaxed);
    }
}

impl fmt::Display for PeakPool {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("PeakPool")
    }
}

impl MemoryPool for PeakPool {
    fn name(&self) -> &str {
        "peak"
    }

    fn grow(&self, _: &MemoryReservation, additional: usize) {
        let now = self.reserved.fetch_add(additional, Relaxed) + additional;
        self.peak.fetch_max(now, Relaxed);
    }

    fn shrink(&self, _: &MemoryReservation, shrink: usize) {
        self.reserved.fetch_sub(shrink, Relaxed);
    }

    fn try_grow(&self, reservation: &MemoryReservation, additional: usize) -> Result<()> {
        self.grow(reservation, additional);
        Ok(())
    }

    fn reserved(&self) -> usize {
        self.reserved.load(Relaxed)
    }
}

/// One table and the queries that read it, each as `(name, sql)`.
struct Case {
    ctx: SessionContext,
    pool: Arc<PeakPool>,
    bytes: usize,
    queries: Vec<(&'static str, String)>,
}

/// A chat turn: the conversation so far, ending with the user's request.
fn chat_prompt(row: usize, turns: usize) -> Value {
    let mut messages = vec![json!({"role": "system", "content": "s".repeat(4_000)})];
    for turn in 0..turns {
        messages.push(json!({"role": "user", "content": format!("question {row}.{turn} {}", "q".repeat(200))}));
        messages.push(json!({"role": "assistant", "content": "a".repeat(1_500)}));
    }
    messages.push(json!({"role": "user", "content": format!("request {row}")}));
    Value::Array(messages)
}

/// An agent loop: the user's request, then tool calls and their large results.
fn agent_prompt(row: usize, steps: usize) -> Value {
    let mut messages = vec![
        json!({"role": "system", "content": "s".repeat(4_000)}),
        json!({"role": "user", "content": format!("request {row}")}),
    ];
    for step in 0..steps {
        let id = format!("call_{row}_{step}");
        messages.push(json!({"role": "assistant", "content": null, "tool_calls": [
            {"id": id, "type": "function", "function": {"name": "search", "arguments": "{\"q\":\"p99\"}"}}
        ]}));
        let rows: Vec<Value> = (0..40)
            .map(|n| json!({"service": format!("svc-{n}"), "p99_ms": n * 7, "status": "ok"}))
            .collect();
        messages.push(json!({"role": "tool", "tool_call_id": id, "content": rows}));
    }
    Value::Array(messages)
}

/// A context with the parser dialect and functions of an OpenObserve search.
fn context(table: &str, batch: RecordBatch) -> (SessionContext, Arc<PeakPool>) {
    let mut config = SessionConfig::new()
        .with_target_partitions(1)
        .set_str("datafusion.sql_parser.dialect", "postgresql");
    config.options_mut().execution.enable_migration_aggregate = false;
    let pool = Arc::new(PeakPool::default());
    let runtime = RuntimeEnvBuilder::new()
        .with_memory_pool(pool.clone())
        .build_arc()
        .unwrap();
    let mut ctx = SessionContext::new_with_config_rt(config, runtime);
    register_builtin_udfs(&ctx);
    datafusion_functions_json::register_all(&mut ctx).unwrap();
    let table_provider = MemTable::try_new(batch.schema(), vec![vec![batch]]).unwrap();
    ctx.register_table(table, Arc::new(table_provider)).unwrap();
    (ctx, pool)
}

/// One row per prompt: the cut alone.
fn prompt_case(prompts: &[String], first: bool) -> Case {
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("p", DataType::Utf8View, true),
    ]));
    let ids = Int64Array::from_iter_values(0..prompts.len() as i64);
    let column = StringViewArray::from_iter_values(prompts);
    let batch = RecordBatch::try_new(schema, vec![Arc::new(ids), Arc::new(column)]).unwrap();
    let (ctx, pool) = context("t", batch);
    let elements = "SELECT id, unnest(json_get_array(p)) AS e, \
         unnest(range(1, CAST(json_length(p) AS BIGINT) + 1)) AS i FROM t";
    let (index, order) = if first { (0, "ASC") } else { (-1, "DESC") };
    let queries = vec![
        (
            "udf",
            format!("SELECT id, json_array_find(p, 'role', {USER_ROLES}, {index}) AS cut FROM t"),
        ),
        (
            "sql",
            format!(
                "SELECT id, first_value(e ORDER BY i {order}) FILTER (WHERE {IS_USER}) AS cut \
                 FROM ({elements}) GROUP BY id"
            ),
        ),
    ];
    let bytes = prompts.iter().map(String::len).sum();
    Case {
        ctx,
        pool,
        bytes,
        queries,
    }
}

/// Spans of `TRACES` traces, each with `LLM_SPANS` prompt spans and one span without a prompt.
fn span_batch(prompt: impl Fn(usize, usize) -> Value) -> RecordBatch {
    let schema = Arc::new(Schema::new(vec![
        Field::new("trace_id", DataType::Int64, false),
        Field::new("span_id", DataType::Int64, false),
        Field::new("start_time", DataType::Int64, false),
        Field::new("p", DataType::Utf8View, true),
    ]));
    let (mut traces, mut spans, mut starts, mut prompts) = (vec![], vec![], vec![], vec![]);
    for trace in 0..TRACES {
        for span in 0..=LLM_SPANS {
            traces.push(trace as i64);
            spans.push((trace * 10 + span) as i64);
            starts.push((trace * 1_000 + span * 10) as i64);
            prompts.push(if span < LLM_SPANS {
                prompt(trace, span + 1).to_string()
            } else {
                String::new()
            });
        }
    }
    let columns: Vec<Arc<dyn Array>> = vec![
        Arc::new(Int64Array::from(traces)),
        Arc::new(Int64Array::from(spans)),
        Arc::new(Int64Array::from(starts)),
        Arc::new(StringViewArray::from_iter_values(prompts)),
    ];
    RecordBatch::try_new(schema, columns).unwrap()
}

/// Each trace's first prompt, as the session queries pick it: uncut (main), cut by the UDF,
/// and cut by SQL per span before the pick.
fn trace_case(batch: RecordBatch, first: bool) -> Case {
    let bytes = batch.column(3).get_array_memory_size();
    let (ctx, pool) = context("s", batch);
    let pick = |expr: &str| {
        format!(
            "SELECT trace_id, FIRST_VALUE({expr} {FIRST_SPAN}) FILTER (WHERE {PRESENT}) AS cut \
             FROM s GROUP BY trace_id"
        )
    };
    let elements = format!(
        "SELECT trace_id, span_id, start_time, unnest(json_get_array(p)) AS e, \
         unnest(range(1, CAST(json_length(p) AS BIGINT) + 1)) AS i FROM s WHERE {PRESENT}"
    );
    let (index, order) = if first { (0, "ASC") } else { (-1, "DESC") };
    let span_cut = format!(
        "SELECT trace_id, span_id, start_time, \
         '[' || first_value(e ORDER BY i {order}) FILTER (WHERE {IS_USER}) || ']' AS cut \
         FROM ({elements}) GROUP BY trace_id, span_id, start_time"
    );
    let udf =
        format!("COALESCE('[' || json_array_find(p, 'role', {USER_ROLES}, {index}) || ']', p)");
    let queries = vec![
        ("main", pick("p")),
        ("udf", pick(&udf)),
        (
            "sql",
            format!(
                "SELECT trace_id, FIRST_VALUE(cut {FIRST_SPAN}) AS cut FROM ({span_cut}) GROUP BY trace_id"
            ),
        ),
    ];
    Case {
        ctx,
        pool,
        bytes,
        queries,
    }
}

async fn run(ctx: &SessionContext, sql: &str) -> Vec<RecordBatch> {
    ctx.sql(sql).await.unwrap().collect().await.unwrap()
}

/// Each row's cut by its key, parsed, so the forms compare by value.
fn cuts(batches: &[RecordBatch]) -> Vec<(i64, Option<Value>)> {
    let mut out = Vec::new();
    for batch in batches {
        let ids = batch
            .column(0)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();
        let column = cast(batch.column(1), &DataType::Utf8).unwrap();
        let column = column.as_any().downcast_ref::<StringArray>().unwrap();
        let parsed = column
            .iter()
            .map(|cut| cut.map(|cut| serde_json::from_str(cut).unwrap()));
        out.extend(ids.values().iter().copied().zip(parsed));
    }
    out.sort_by_key(|(id, _)| *id);
    out
}

/// Makes sure that the UDF and the SQL cut alike, prints each query's peak reserved memory,
/// then times each query.
fn bench_case(c: &mut Criterion, runtime: &Runtime, name: &str, case: &Case) {
    let mut results = Vec::new();
    for (query, sql) in &case.queries {
        case.pool.reset();
        let batches = runtime.block_on(run(&case.ctx, sql));
        let peak = case.pool.peak.load(Relaxed);
        eprintln!("{name}/{query}: peak reserved {} KiB", peak / 1024);
        results.push((*query, cuts(&batches)));
    }
    let by_name = |wanted: &str| {
        results
            .iter()
            .find(|(query, _)| *query == wanted)
            .map(|(_, cuts)| cuts)
    };
    let udf = by_name("udf").unwrap();
    assert!(
        udf.iter().all(|(_, cut)| cut.is_some()),
        "{name}: every prompt has a user message"
    );
    assert_eq!(
        by_name("sql").unwrap(),
        udf,
        "{name}: the UDF and the SQL cut alike"
    );

    let mut group = c.benchmark_group(name);
    group
        .sample_size(20)
        .throughput(Throughput::Bytes(case.bytes as u64));
    for (query, sql) in &case.queries {
        group.bench_function(*query, |b| b.iter(|| runtime.block_on(run(&case.ctx, sql))));
    }
    group.finish();
}

fn bench_cuts(c: &mut Criterion) {
    let runtime = Runtime::new().unwrap();
    let chat: Vec<String> = (0..ROWS)
        .map(|row| chat_prompt(row, 20).to_string())
        .collect();
    let agent: Vec<String> = (0..ROWS)
        .map(|row| agent_prompt(row, 10).to_string())
        .collect();
    for (shape, prompts) in [("chat", &chat), ("agent", &agent)] {
        bench_case(
            c,
            &runtime,
            &format!("first_user_message/{shape}"),
            &prompt_case(prompts, true),
        );
        bench_case(
            c,
            &runtime,
            &format!("last_user_message/{shape}"),
            &prompt_case(prompts, false),
        );
    }
    let chat_spans = || span_batch(|trace, span| chat_prompt(trace, span * 5));
    let agent_spans = || span_batch(|trace, span| agent_prompt(trace, span * 3));
    for (shape, spans) in [("chat", chat_spans()), ("agent", agent_spans())] {
        bench_case(
            c,
            &runtime,
            &format!("session_list_prompt/{shape}"),
            &trace_case(spans.clone(), true),
        );
        bench_case(
            c,
            &runtime,
            &format!("session_turn_prompt/{shape}"),
            &trace_case(spans, false),
        );
    }
}

criterion_group!(benches, bench_cuts);
criterion_main!(benches);
