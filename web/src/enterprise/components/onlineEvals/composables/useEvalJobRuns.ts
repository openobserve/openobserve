// Eval Job detail — Runs + Failures tab data.
// Queries `_evaluator` for invocations of a single job. KPIs (total runs,
// success rate, avg latency) come from a single rollup query; the runs table
// comes from a separate hits query that's lazily fired only when the Runs or
// Failures tab is active. A third small query rolls failures up by scorer so
// the Failures tab can show which scorer is the culprit.

import { computed, getCurrentScope, onScopeDispose, ref, watch, type Ref } from "vue";
import { useLLMStreamQuery } from "@/plugins/traces/composables/useLLMStreamQuery";
import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import {
  buildEvaluatorAgentFilterWhere,
  combineWhere,
  type AgentFilterSelection,
} from "../utils/agentFilterSql";

export type RunStatus = "success" | "error" | "timeout" | "skipped" | "unknown";

export interface JobRunKpis {
  totalRuns: number | null;
  successRate: number | null; // 0-100
  avgLatencyMs: number | null;
  failureCount: number | null;
}

export interface JobRunRow {
  /** Span id from `_evaluator` itself — used as row key. */
  id: string;
  /** Trace id from `_evaluator` — opens the complete evaluator execution. */
  evaluatorTraceId: string;
  timestampMs: number;
  status: RunStatus;
  scorerId: string;
  targetSpanId: string;
  targetTraceId: string;
  targetStream: string;
  targetStreamType: string;
  latencyMs: number | null;
  scoreNumeric: number | null;
  scoreBoolean: boolean | null;
  scoreCategorical: string | null;
  scoreDisplay: string;
}

const EMPTY_KPIS: JobRunKpis = {
  totalRuns: null,
  successRate: null,
  avgLatencyMs: null,
  failureCount: null,
};

// Each evaluation invocation writes one root/summary `_evaluator` span
// (`online_eval.evaluate`, `is_root`) with NO `attributes_scorer_id` — plus one
// child span per scorer that DOES carry it. A "run" here means a single scorer
// invocation, so restrict every query to scorer-bearing rows. Without this the
// root/summary spans (and skipped spans, which also lack a scorer id) leak into
// the table as "(unknown scorer)" rows — score `—`, 0ms latency — and skew the
// KPIs (inflated run count + success rate, deflated avg latency).
const SCORER_ROW_FILTER = "attributes_scorer_id IS NOT NULL AND attributes_scorer_id != ''";

function toNumber(v: unknown): number | null {
  if (v == null) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function bucketToMs(bucket: unknown): number {
  if (typeof bucket === "number") {
    return bucket > 1e14 ? Math.round(bucket / 1000) : bucket;
  }
  if (typeof bucket === "string") {
    const parsed = Date.parse(bucket);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function parseStatus(raw: unknown): RunStatus {
  const s = typeof raw === "string" ? raw.toLowerCase() : "";
  if (s === "success" || s === "error" || s === "timeout" || s === "skipped") return s;
  return "unknown";
}

function extractScore(response: unknown): {
  numeric: number | null;
  boolean: boolean | null;
  categorical: string | null;
} {
  if (response == null) {
    return { numeric: null, boolean: null, categorical: null };
  }
  let parsed: any = response;
  if (typeof response === "string") {
    try {
      parsed = JSON.parse(response);
    } catch {
      return { numeric: null, boolean: null, categorical: null };
    }
  }
  if (parsed && typeof parsed === "object") {
    const n = toNumber(parsed.value_numeric ?? parsed.score ?? parsed.value);
    const b =
      typeof parsed.value_boolean === "boolean"
        ? parsed.value_boolean
        : typeof parsed.passed === "boolean"
          ? parsed.passed
          : null;
    const c =
      typeof parsed.value_categorical === "string"
        ? parsed.value_categorical
        : typeof parsed.category === "string"
          ? parsed.category
          : null;
    return { numeric: n, boolean: b, categorical: c };
  }
  return { numeric: null, boolean: null, categorical: null };
}

function scoreDisplayFrom(score: {
  numeric: number | null;
  boolean: boolean | null;
  categorical: string | null;
}): string {
  if (score.numeric != null) return score.numeric.toFixed(2);
  if (score.boolean != null) return score.boolean ? "true" : "false";
  if (score.categorical != null) return score.categorical;
  return "—";
}

interface KpiRow {
  total_runs?: number | string;
  success_runs?: number | string;
  failure_runs?: number | string;
  avg_latency_ms?: number | string | null;
}

interface RawRunRow {
  _timestamp?: string | number;
  trace_id?: string;
  attributes_status?: string;
  attributes_latency_ms?: number | string | null;
  attributes_scorer_id?: string | null;
  attributes_target_span_id?: string | null;
  attributes_target_trace_id?: string | null;
  attributes_target_stream?: string | null;
  attributes_target_stream_type?: string | null;
  attributes_response?: any;
  span_id?: string;
}

/** Maps a raw `_evaluator` hit into a typed run row — shared by the runs and
 * failures queries, which select the same columns. */
function mapRunRow(r: RawRunRow): JobRunRow {
  const score = extractScore(r.attributes_response);
  return {
    id: r.span_id ?? `${r._timestamp ?? ""}-${r.attributes_target_span_id ?? ""}`,
    evaluatorTraceId: r.trace_id ?? "",
    timestampMs: bucketToMs(r._timestamp),
    status: parseStatus(r.attributes_status),
    scorerId: r.attributes_scorer_id ?? "",
    targetSpanId: r.attributes_target_span_id ?? "",
    targetTraceId: r.attributes_target_trace_id ?? "",
    targetStream: r.attributes_target_stream ?? "",
    targetStreamType: r.attributes_target_stream_type ?? "traces",
    latencyMs: toNumber(r.attributes_latency_ms),
    scoreNumeric: score.numeric,
    scoreBoolean: score.boolean,
    scoreCategorical: score.categorical,
    scoreDisplay: scoreDisplayFrom(score),
  };
}

export interface JobRunsWindow {
  startUs: number;
  endUs: number;
}

export function useEvalJobRuns(
  jobId: Ref<string | null>,
  /** Active window. */
  dateWindow: Ref<JobRunsWindow>,
  /** Toggled to `true` by the parent only when the Runs or Failures tab is
   * active, so the (heavier) runs + failures hits queries don't fire while a
   * different tab is open. KPIs always run when `jobId` is set since the KPI
   * strip is visible in every tab. */
  tableEnabled: Ref<boolean>,
  agentFilter?: Ref<AgentFilterSelection | null | undefined>,
) {
  const { executeQuery, cancelAll } = useLLMStreamQuery({ cancelOnServer: true });
  const isLoadingKpis = ref(false);
  const isLoading = ref(false);
  const lastRunAt = ref<number | null>(null);
  // Only the latest read of each kind lands, so a slower earlier window never overwrites a newer one.
  let kpiSeq = 0;
  let tableSeq = 0;
  const kpis = ref<JobRunKpis>({ ...EMPTY_KPIS });
  const runs = ref<JobRunRow[]>([]);
  const failures = ref<JobRunRow[]>([]);

  const kpiSql = computed<string | null>(() => {
    const id = jobId.value;
    if (!id) return null;
    const where = combineWhere(
      `CAST(attributes_job_id AS VARCHAR) = ${sqlLiteral(id)}`,
      buildEvaluatorAgentFilterWhere(agentFilter?.value ?? null),
      SCORER_ROW_FILTER,
    );
    return [
      "SELECT",
      "  COUNT(*) AS total_runs,",
      "  COUNT(CASE WHEN attributes_status = 'success' THEN 1 END) AS success_runs,",
      "  COUNT(CASE WHEN attributes_status IN ('error', 'timeout') THEN 1 END) AS failure_runs,",
      // `attributes_latency_ms` is auto-inferred as Utf8 when the SDK
      // emits the value as a JSON string. AVG requires a numeric input,
      // so TRY_CAST to Double — unparseable values become NULL and AVG
      // silently skips them.
      "  AVG(TRY_CAST(attributes_latency_ms AS DOUBLE)) AS avg_latency_ms",
      'FROM "_evaluator"',
      `WHERE ${where}`,
    ].join("\n");
  });

  const runsSql = computed<string | null>(() => {
    const id = jobId.value;
    if (!id) return null;
    const where = combineWhere(
      `CAST(attributes_job_id AS VARCHAR) = ${sqlLiteral(id)}`,
      buildEvaluatorAgentFilterWhere(agentFilter?.value ?? null),
      SCORER_ROW_FILTER,
    );
    return [
      "SELECT",
      "  span_id,",
      "  trace_id,",
      "  _timestamp,",
      "  attributes_status,",
      "  attributes_latency_ms,",
      "  attributes_scorer_id,",
      "  attributes_target_span_id,",
      "  attributes_target_trace_id,",
      "  attributes_target_stream,",
      "  attributes_target_stream_type,",
      "  attributes_response",
      'FROM "_evaluator"',
      `WHERE ${where}`,
      "ORDER BY _timestamp DESC",
      "LIMIT 200",
    ].join("\n");
  });

  // Same columns as the runs query but restricted to failed statuses, so the
  // Failures tab surfaces failures across the whole window — not just the ones
  // that happen to fall within the latest 200 runs.
  const failuresSql = computed<string | null>(() => {
    const id = jobId.value;
    if (!id) return null;
    const where = combineWhere(
      `CAST(attributes_job_id AS VARCHAR) = ${sqlLiteral(id)}`,
      buildEvaluatorAgentFilterWhere(agentFilter?.value ?? null),
      SCORER_ROW_FILTER,
      "attributes_status IN ('error', 'timeout')",
    );
    return [
      "SELECT",
      "  span_id,",
      "  trace_id,",
      "  _timestamp,",
      "  attributes_status,",
      "  attributes_latency_ms,",
      "  attributes_scorer_id,",
      "  attributes_target_span_id,",
      "  attributes_target_trace_id,",
      "  attributes_target_stream,",
      "  attributes_target_stream_type,",
      "  attributes_response",
      'FROM "_evaluator"',
      `WHERE ${where}`,
      "ORDER BY _timestamp DESC",
      "LIMIT 200",
    ].join("\n");
  });

  async function refreshKpis() {
    if (!jobId.value || !kpiSql.value) return;
    const { startUs, endUs } = dateWindow.value;
    const mine = ++kpiSeq;
    isLoadingKpis.value = true;
    try {
      // An aggregate's partitions stream its running answer, so each batch replaces the last.
      const kpiHits = await executeQuery(kpiSql.value, startUs, endUs, "traces", {
        replaceStreamingAggs: true,
      }).catch((err) => {
        console.warn("[JobRuns:kpis] failed", err);
        return [] as KpiRow[];
      });
      if (mine !== kpiSeq) return;
      lastRunAt.value = Date.now();
      const k = (kpiHits as KpiRow[])[0] ?? null;
      if (k) {
        const total = toNumber(k.total_runs) ?? 0;
        const success = toNumber(k.success_runs) ?? 0;
        kpis.value = {
          totalRuns: total,
          successRate: total > 0 ? (success / total) * 100 : null,
          avgLatencyMs: toNumber(k.avg_latency_ms),
          failureCount: toNumber(k.failure_runs),
        };
      } else {
        kpis.value = { ...EMPTY_KPIS };
      }
    } finally {
      if (mine === kpiSeq) isLoadingKpis.value = false;
    }
  }

  async function refreshTables() {
    if (!tableEnabled.value || !jobId.value) return;
    const { startUs, endUs } = dateWindow.value;
    const mine = ++tableSeq;
    isLoading.value = true;
    try {
      const [runHits, failureHits] = await Promise.all([
        runsSql.value
          ? executeQuery(runsSql.value, startUs, endUs, "traces").catch((err) => {
              console.warn("[JobRuns:runs] failed", err);
              return [] as RawRunRow[];
            })
          : Promise.resolve([] as RawRunRow[]),
        failuresSql.value
          ? executeQuery(failuresSql.value, startUs, endUs, "traces").catch((err) => {
              console.warn("[JobRuns:failures] failed", err);
              return [] as RawRunRow[];
            })
          : Promise.resolve([] as RawRunRow[]),
      ]);
      if (mine !== tableSeq) return;

      runs.value = (runHits as RawRunRow[]).map(mapRunRow);
      failures.value = (failureHits as RawRunRow[]).map(mapRunRow);
    } finally {
      if (mine === tableSeq) isLoading.value = false;
    }
  }

  async function refresh() {
    await Promise.all([refreshKpis(), refreshTables()]);
  }

  // Cancelled streams never settle, so the loads are dropped and the rows on screen stay.
  function cancel() {
    kpiSeq++;
    tableSeq++;
    cancelAll();
    isLoadingKpis.value = false;
    isLoading.value = false;
  }
  if (getCurrentScope()) onScopeDispose(cancel);

  // KPIs are eager — fire whenever jobId or window changes, regardless of tab.
  watch(
    [jobId, dateWindow, agentFilter ?? ref(null)],
    () => {
      if (jobId.value) void refreshKpis();
      else kpis.value = { ...EMPTY_KPIS };
    },
    { immediate: true },
  );

  // Runs + failures queries are lazy — only fire when the Runs or Failures tab
  // is active.
  watch(
    [jobId, tableEnabled, dateWindow, agentFilter ?? ref(null)],
    () => {
      if (tableEnabled.value) void refreshTables();
      else {
        runs.value = [];
        failures.value = [];
      }
    },
    { immediate: true },
  );

  return {
    lastRunAt,
    isLoading,
    isLoadingKpis,
    kpis,
    runs,
    failures,
    refresh,
    cancel,
    refreshKpis,
    refreshTables,
  };
}
