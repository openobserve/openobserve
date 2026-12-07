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

import { getCurrentScope, onScopeDispose, ref, type Ref } from "vue";
import { useStore, type Store } from "vuex";
import patternsService from "@/services/patterns";
import useHttpStreaming from "@/composables/useStreamingSearch";
import { streamSearch } from "@/composables/assistant/pure";
import { b64EncodeUnicode } from "@/utils/formatters";
import { generateTraceContext } from "@/utils/zincutils";
import {
  PRIORITY,
  createPreviewQueue,
  isCancelled,
} from "@/composables/metrics/useMetricsPreviewQueue";
import { gt } from "@/types/i18n";
import { timestampToTimezoneDate } from "@/utils/timezone";
import { readFieldChartOverrides, type FieldChartKind } from "@/utils/fieldChartKind";
import {
  buildBinsCompareSql,
  buildBinsSql,
  buildCountSql,
  buildHistogramSql,
  histogramRowLimit,
  buildNumericStatsCompareSql,
  buildNumericStatsSql,
  buildPatternsSql,
  buildSampleSql,
  buildSideCountSql,
  buildSides,
  buildSlowThresholdSql,
  buildTogetherCompareSql,
  buildValuesCompareSql,
  buildValuesSql,
  binEdgeValue,
  computeBinSpec,
  beforeWindow,
  detectErrorRule,
  detectSlowField,
  durationUnit,
  needsSlowThreshold,
  recentSplit,
  sampleColumns,
  selectCandidateFields,
  sidePopulations,
  usesSampling,
  type DrillDownCandidate,
  type DrillDownPopulation,
  type DrillDownSideKey,
  selectionInRange,
} from "./drilldownSql";
import {
  PATTERNS_FIELD,
  buildPatternsRow,
  buildRow,
  countTogether,
  describeRules,
  evaluateTogether,
  fillHistogram,
  parseBins,
  parseBreakdownHistogram,
  parseHistogram,
  parseHistogramInterval,
  parsePatternsResponse,
  parseSideBatch,
  parseValueCompareRows,
  parseValueRows,
  pickTogetherPairs,
  rankRows,
  sampleBinCounts,
  sampleFieldStats,
  splitSeries,
  toNumber,
  withFieldShares,
  type SideFieldStats,
} from "./drilldownScoring";
import type {
  DrillDownAnalysis,
  DrillDownAnalysisInput,
  DrillDownAnalysisState,
  DrillDownErrorInfo,
  DrillDownPageHistogram,
  DrillDownRow,
  DrillDownSampleInfo,
  DrillDownSides,
  DrillDownTogether,
} from "./types";

const MAX_CONCURRENT = 4;

/** `state.error` for a failure without a message; the UI shows its own text for it. */
export const UNKNOWN_ERROR = "unknown";

type Hit = Record<string, unknown>;
interface ScheduleOptions {
  priority?: number;
  /** Stable job key, so queued work for one panel can be found and cancelled. */
  key?: string;
}

/** Each side's sampled rows (traces); every panel, bin and Seen together is computed from them. */
interface SampleSet {
  selection: Hit[];
  baseline: Hit[];
  info: DrillDownSampleInfo;
}

type Schedule = <T>(task: () => Promise<T>, opts?: ScheduleOptions) => Promise<T>;

/** Candidates a run scores up front, one grid page; the rest load on demand. */
export const FIRST_PAGE = 12;

interface RunContext {
  gen: number;
  input: DrillDownAnalysisInput;
  sides: DrillDownAnalysisState["sides"];
  comparing: boolean;
  sideKeys: DrillDownSideKey[];
  signal: AbortSignal;
  schedule: Schedule;
  candidates: Map<string, DrillDownCandidate>;
  rows: Map<string, DrillDownRow>;
  distinct: Map<string, number>;
  numeric: Map<string, { selection: SideFieldStats; baseline: SideFieldStats | null }>;
  binsRequested: Set<string>;
  /** Candidate identity without pins, since pins only change presentation. */
  candidateKey: string;
  scoringDone: boolean;
  /** Fields asked for by scoreFields before the main batches finished. */
  deferred: Set<string>;
  /** Fields whose chart kind changed before the main batches finished. */
  rescore: Set<string>;
  /** The previous run's rows, shown until this run scores them again (refresh of the same scope). */
  stale: Map<string, DrillDownRow>;
  /** Bins jobs per field, so a panel leaving the viewport drops its queued work. */
  binsJobs: Map<string, { keys: string[]; started: boolean }>;
  /** Traces: loaded once per run; scrolling, kind switches and checked fields reuse it. */
  samples: SampleSet | null;
  samplesLoading: Promise<SampleSet> | null;
  /** Logs, not comparing: the row total, read from the histogram once it lands. */
  totalsLoading: Promise<number[]> | null;
  /** Row total of this run's histogram; null until it lands. */
  histogramTotal: number | null;
  /** The histogram failed, so a total falls back to a count query. */
  histogramFailed: boolean;
  /** Totals waiting for the histogram. */
  histogramWaiters: ((total: number | null) => void)[];
  /** Logs: the Log patterns panel is laid out; it extracts only once on screen. */
  patternsSlot: boolean;
  /** Sides a count found empty, known as soon as that count lands. */
  emptySides: Set<DrillDownSideKey>;
  /** Logs: candidates whose panels are off screen; each is queried once its panel scrolls into view. */
  lazy: Set<string>;
  /** The sides are final (a slow preset's p90 is known), so woken panels may query. */
  sidesReady: boolean;
  /** Side preparation was started for this context, so a resume never queries the threshold twice. */
  sidesStarted: boolean;
  /** Seen together was evaluated for this run. */
  togetherDone: boolean;
  /** Ranked candidates past the first page, in rank order, for loadMore. */
  backlog: DrillDownCandidate[];
  /** How many backlog fields this view has loaded, so a refresh loads as many. */
  loaded: number;
  /** Cache entry this run writes and keeps in step with later bins and extras. */
  cacheKey?: string;
  /** Fields scored on request (scoreFields), outside the ranked candidates. */
  extras: Set<string>;
  /** Side totals come from this run's first batch, even while stale totals are on screen. */
  totalsSet: boolean;
  /** Bumped per histogram query, so only the newest one (latest breakdown) may land. */
  histogramGen: number;
  /** Breakdown the histogram on screen was drawn for. */
  histogramField: string | null;
  /** The histogram waits for the page's own, which is still loading. */
  histogramDeferred?: boolean;
  /** Drops this run's own histogram query, queued or in flight. */
  stopHistogram: (() => void) | null;
}

interface SearchStoreState {
  zoConfig?: { sql_base64_enabled?: boolean; all_fields_name?: string };
  timezone?: string;
  selectedOrganization?: { identifier?: string } | null;
}

class StaleRunError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isAbortError = (err: unknown): boolean => {
  if (err instanceof StaleRunError || isCancelled(err)) return true;
  if (!isRecord(err)) return false;
  return err.name === "CanceledError" || err.name === "AbortError" || err.code === "ERR_CANCELED";
};

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** Reads message, detail, code and trace id the way the logs page does for a failed search. */
const errorInfo = (err: unknown): DrillDownErrorInfo => {
  if (!isRecord(err)) {
    const message = text(err);
    return message === undefined ? { message: "", unknown: true } : { message };
  }
  const response = isRecord(err.response) ? err.response : null;
  const data = response && isRecord(response.data) ? response.data : null;
  const message = text(data?.message) ?? text(data?.error) ?? text(err.message);
  const info: DrillDownErrorInfo =
    message === undefined ? { message: "", unknown: true } : { message };
  const detail = text(data?.error_detail);
  const code = toNumber(data?.code) ?? toNumber(response?.status);
  const traceId = text(data?.trace_id) ?? text(err.trace_id);
  if (detail !== undefined) info.detail = detail;
  if (code !== null) info.code = code;
  if (traceId !== undefined) info.traceId = traceId;
  return info;
};

const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 5;

interface CacheEntry {
  at: number;
  snapshot: Pick<
    DrillDownAnalysisState,
    | "histogram"
    | "histogramSeries"
    | "histogramInterval"
    | "together"
    | "selectionTotal"
    | "baselineTotal"
    | "sides"
    | "comparing"
    | "sample"
  > & {
    slowThreshold: number | null;
    slowEmpty: boolean;
    histogramField: string | null;
    togetherDone: boolean;
  };
  rows: Map<string, DrillDownRow>;
  samples: SampleSet | null;
  distinct: Map<string, number>;
  numeric: RunContext["numeric"];
}

// Module scope so a remounted Drill down (Search -> Drill down) reuses finished work.
const analysisCache = new Map<string, CacheEntry>();

export const clearDrilldownCache = () => analysisCache.clear();

const pruneExpired = (now: number) => {
  for (const [key, entry] of analysisCache) {
    if (now - entry.at > CACHE_TTL_MS) analysisCache.delete(key);
  }
};

const watchedStores = new WeakSet<object>();

const orgOf = (state: SearchStoreState | undefined): string | null =>
  state?.selectedOrganization?.identifier ?? null;

// Rows of another org or user must not outlive their session, even though keys already carry the org.
const clearOnSessionChange = (store: Store<SearchStoreState> | undefined) => {
  if (!store || typeof store.subscribe !== "function" || watchedStores.has(store)) return;
  watchedStores.add(store);
  let org = orgOf(store.state);
  store.subscribe((mutation, state) => {
    if (mutation.type === "logout") analysisCache.clear();
    if (mutation.type !== "setSelectedOrganization") return;
    const next = orgOf(state);
    if (next !== org) analysisCache.clear();
    org = next;
  });
};

/** What the user is looking at; a change of only time, run or sampled candidates is a refresh. */
const viewKey = (c: RunContext): string =>
  JSON.stringify([
    c.input.org,
    c.input.streamName,
    c.input.streamType,
    c.input.baseFilter,
    c.input.selection ? [c.input.selection.start, c.input.selection.end] : null,
    c.input.preset,
    c.input.customSelection?.sql ?? null,
    c.input.baselineMode ?? "rest",
    c.input.timestampColumn,
  ]);

/** Everything that shapes a run except when it ran. */
const scopeKey = (c: RunContext): string =>
  JSON.stringify([
    c.input.org,
    c.input.streamName,
    c.input.streamType,
    c.input.baseFilter,
    c.input.selection ? [c.input.selection.start, c.input.selection.end] : null,
    c.input.preset,
    c.input.customSelection?.sql ?? null,
    c.input.baselineMode ?? "rest",
    c.input.timestampColumn,
    c.candidateKey,
  ]);

const cacheKey = (c: RunContext): string =>
  JSON.stringify([scopeKey(c), c.input.range.start, c.input.range.end, c.input.runKey ?? null]);

const readCache = (key: string): CacheEntry | null => {
  pruneExpired(Date.now());
  return analysisCache.get(key) ?? null;
};

/** Re-copies a run's rows into its cache entry, if it has one, after bins or extras land. */
const syncCache = (
  key: string | undefined,
  rows: Map<string, DrillDownRow>,
  distinct: Map<string, number>,
  numeric: CacheEntry["numeric"],
) => {
  const entry = key === undefined ? undefined : analysisCache.get(key);
  if (!entry || key === undefined) return;
  analysisCache.set(key, {
    ...entry,
    rows: new Map(rows),
    distinct: new Map(distinct),
    numeric: new Map(numeric),
  });
};

const writeCache = (key: string, entry: CacheEntry) => {
  pruneExpired(Date.now());
  analysisCache.delete(key);
  analysisCache.set(key, entry);
  while (analysisCache.size > CACHE_MAX_ENTRIES) {
    const oldest = analysisCache.keys().next().value;
    if (oldest === undefined) break;
    analysisCache.delete(oldest);
  }
};

const emptyState = (): DrillDownAnalysisState => ({
  sides: { mode: "none", common: "", selection: "", baseline: "" },
  comparing: false,
  histogram: [],
  histogramInterval: null,
  histogramLoading: false,
  rows: [],
  pendingFields: 0,
  together: null,
  selectionTotal: null,
  baselineTotal: null,
  errorsPresetAvailable: false,
  sample: null,
  error: null,
});

export function useDrilldownAnalysis(): DrillDownAnalysis {
  const store = useStore<SearchStoreState>();
  clearOnSessionChange(store);
  const streaming = useHttpStreaming();
  const state: Ref<DrillDownAnalysisState> = ref(emptyState());
  // One capped, priority-ordered queue for every request this view sends.
  const queue = createPreviewQueue(MAX_CONCURRENT);
  let jobSeq = 0;
  // Null until the UI reports which panels are on screen; then bins of off-screen panels wait.
  let visible: Set<string> | null = null;
  let generation = 0;
  let controller: AbortController | null = null;
  let ctx: RunContext | null = null;
  let runId = 0;
  // Refresh re-runs of the same scope reuse these instead of re-extracting patterns.
  let lastFinished: {
    scope: string;
    patterns: DrillDownRow | null;
    together: DrillDownTogether | null;
  } | null = null;

  const isStale = (c: RunContext) => c.gen !== generation;

  const ignorable = (c: RunContext, err: unknown) =>
    isStale(c) || isAbortError(err) || c.signal.aborted;

  const fail = (c: RunContext, err: unknown) => {
    if (ignorable(c, err) || state.value.error !== null) return;
    const info = errorInfo(err);
    // The UI words an unknown failure itself; error stays non-empty so it still shows.
    state.value.error = info.unknown ? UNKNOWN_ERROR : info.message;
    state.value.errorDetail = info;
  };

  /** A field's own failure stays on that field so the other panels keep working. */
  const failFields = (c: RunContext, fields: string[], err: unknown) => {
    if (ignorable(c, err)) return;
    const info = errorInfo(err);
    const next = { ...(state.value.fieldErrors ?? {}) };
    fields.forEach((f) => (next[f] = info));
    state.value.fieldErrors = next;
  };

  const clearFieldError = (field: string) => {
    const current = state.value.fieldErrors;
    if (!current || !(field in current)) return;
    const next = { ...current };
    delete next[field];
    state.value.fieldErrors = next;
  };

  // Totals on screen may still be the previous run's during a refresh, so only this run's count.
  const sideTotal = (c: RunContext, side: DrillDownSideKey): number | null => {
    if (!c.totalsSet) return side === "baseline" && c.sides.baselineOutOfRange ? 0 : null;
    return side === "selection" ? state.value.selectionTotal : state.value.baselineTotal;
  };

  const anySideEmpty = (c: RunContext) => c.sideKeys.some((side) => sideTotal(c, side) === 0);

  const requestBody = (c: RunContext, sql: string, extra: Record<string, unknown> = {}) => {
    const body: { query: Record<string, unknown>; encoding?: string } = {
      query: {
        sql,
        start_time: c.input.range.start,
        end_time: c.input.range.end,
        from: 0,
        size: -1,
        ...extra,
      },
    };
    if (store?.state?.zoConfig?.sql_base64_enabled) {
      body.encoding = "base64";
      body.query.sql = b64EncodeUnicode(sql);
    }
    return body;
  };

  // Streamed so an abort (new run, Cancel query, unmount) also cancels the query on the server.
  const search = async (
    c: RunContext,
    sql: string,
    window: { start: number; end: number } = c.input.range,
    signal: AbortSignal = c.signal,
    panel = true,
  ): Promise<unknown> => {
    if (isStale(c) || signal.aborted) throw new StaleRunError();
    const data = await streamSearch(
      streaming,
      {
        org: c.input.org,
        sql,
        startTime: window.start,
        endTime: window.end,
        streamType: c.input.streamType,
        size: -1,
        signal,
        // Logs panels are Insights panels, so the server checks the Insights permission for them.
        searchType: panel && !usesSampling(c.input.streamType) ? "insights" : "ui",
      },
      generateTraceContext().traceId,
    );
    if (isStale(c)) throw new StaleRunError();
    return data;
  };

  const hitsOf = (data: unknown): Hit[] => {
    const hits = isRecord(data) ? data.hits : null;
    return Array.isArray(hits) ? hits.filter(isRecord) : [];
  };

  const query = async (
    c: RunContext,
    sql: string,
    window?: { start: number; end: number },
  ): Promise<Hit[]> => hitsOf(await search(c, sql, window));

  // As the Traces comparison does, per side: an exact count, then a span_id-hash sample sized from it.
  const fetchSamples = async (c: RunContext): Promise<SampleSet> => {
    const pops = sidePopulations(c.input, c.sides);
    const sides: (DrillDownPopulation | null)[] = c.comparing
      ? [pops.selection, pops.baseline]
      : [pops.selection];
    const stream = c.input.streamName;
    const counts = await Promise.all(
      sides.map((pop) =>
        pop === null
          ? Promise.resolve(0)
          : c.schedule(async () => {
              const hits = await query(c, buildCountSql(stream, pop.where), pop);
              return toNumber(hits[0]?.n) ?? 0;
            }),
      ),
    );
    if (isStale(c)) throw new StaleRunError();
    c.totalsSet = true;
    state.value.selectionTotal = counts[0];
    state.value.selectionEmpty = counts[0] === 0;
    if (c.comparing) {
      state.value.baselineTotal = counts[1] ?? 0;
      state.value.baselineEmpty = (counts[1] ?? 0) === 0;
    }
    // With either side empty nothing is compared, so neither side is sampled.
    const anyEmpty = counts.some((n) => n === 0);
    const columns = sampleColumns(c.input.fields, candidateOptions(c.input));
    const rows = await Promise.all(
      sides.map((pop, i) =>
        pop === null || anyEmpty
          ? Promise.resolve<Hit[]>([])
          : c.schedule(() => query(c, buildSampleSql(stream, pop.where, columns, counts[i]), pop)),
      ),
    );
    if (isStale(c)) throw new StaleRunError();
    const info: DrillDownSampleInfo = {
      size: rows.reduce((sum, r) => sum + r.length, 0),
      estimated: counts.some((n, i) => n > rows[i].length),
      cappedBaseline:
        pops.capped && pops.baseline
          ? { start: pops.baseline.start, end: pops.baseline.end }
          : null,
    };
    state.value.sample = info;
    return { selection: rows[0], baseline: rows[1] ?? [], info };
  };

  const ensureSamples = (c: RunContext): Promise<SampleSet> => {
    if (c.samples) return Promise.resolve(c.samples);
    if (c.samplesLoading) return c.samplesLoading;
    const loading = fetchSamples(c).then((set) => {
      c.samples = set;
      return set;
    });
    c.samplesLoading = loading;
    // A failed load is dropped, so a field's Retry asks again.
    loading.catch(() => {
      if (c.samplesLoading === loading) c.samplesLoading = null;
    });
    return loading;
  };

  // A side known to hold no rows answers itself, so no query is built against nothing.
  const runSides = (
    c: RunContext,
    build: (side: DrillDownSideKey) => string,
    job: { priority?: number; tag?: string; onStart?: () => void } = {},
  ) =>
    Promise.all(
      c.sideKeys.map((side) =>
        sideTotal(c, side) === 0
          ? Promise.resolve<Hit[]>([])
          : c.schedule(
              () => {
                // Queued before the side counts landed; a side they found empty needs no query.
                if (c.emptySides.has(side)) return Promise.resolve<Hit[]>([]);
                job.onStart?.();
                return query(c, build(side));
              },
              {
                priority: job.priority,
                key: job.tag === undefined ? undefined : `${c.gen}:${job.tag}:${side}`,
              },
            ),
      ),
    );

  const publishLazy = (c: RunContext) => {
    state.value.lazyFields = [...c.lazy];
    const extras = [...c.extras].filter((f) => !c.candidates.has(f));
    // Last, so the slow extraction starts only for a reader who scrolls down to it.
    const patterns = c.patternsSlot ? [PATTERNS_FIELD] : [];
    state.value.candidateFields = [...c.candidates.keys(), ...extras, ...patterns];
  };

  const publishRows = (c: RunContext) => {
    const carried = [...c.stale.values()].filter((r) => !c.rows.has(r.field));
    state.value.rows = rankRows(
      [...c.rows.values(), ...carried],
      c.input.pinned,
      c.comparing,
      c.distinct,
      new Set([...c.candidates.keys(), ...c.extras]),
    );
  };

  /** The page's histogram when it is this run's exact histogram query: stream, range, common filter and breakdown. */
  const matchingPageHistogram = (c: RunContext): DrillDownPageHistogram | null => {
    const page = c.input.pageHistogram;
    if (!page) return null;
    const breakdown = c.input.histogramBreakdown?.field || null;
    return page.streamName === c.input.streamName &&
      page.range.start === c.input.range.start &&
      page.range.end === c.input.range.end &&
      page.filter.trim() === c.sides.common.trim() &&
      (page.breakdownField || null) === breakdown
      ? page
      : null;
  };

  const settleHistogram = (c: RunContext, buckets: DrillDownPageHistogram["buckets"] | null) => {
    c.histogramTotal = buckets === null ? null : buckets.reduce((sum, b) => sum + b.count, 0);
    c.histogramFailed = buckets === null;
    const waiters = c.histogramWaiters.splice(0);
    waiters.forEach((resolve) => resolve(c.histogramTotal));
  };

  const adoptPageHistogram = (c: RunContext, page: DrillDownPageHistogram) => {
    // A newer generation keeps this run's own query, if one is in flight, from landing over it.
    c.histogramGen++;
    c.stopHistogram?.();
    c.stopHistogram = null;
    c.histogramField = page.breakdownField || null;
    state.value.histogramInterval = page.interval;
    state.value.histogramSeries = c.histogramField === null ? undefined : (page.series ?? []);
    state.value.histogram = fillHistogram(page.buckets, c.input.range, page.interval);
    state.value.histogramLoading = false;
    settleHistogram(c, page.buckets);
  };

  const runHistogram = async (c: RunContext) => {
    const page = matchingPageHistogram(c);
    if (page) {
      adoptPageHistogram(c, page);
      return;
    }
    // The page is about to land this same histogram; setPageHistogram adopts it or queries once it settles.
    if (c.input.pageHistogramPending === true) {
      c.histogramDeferred = true;
      state.value.histogramLoading = true;
      return;
    }
    c.histogramDeferred = false;
    // A newer breakdown supersedes the query in flight, so the server stops working on it too.
    c.stopHistogram?.();
    const gen = ++c.histogramGen;
    const latest = () => !isStale(c) && gen === c.histogramGen;
    const key = `${c.gen}:histogram:${gen}`;
    const own = new AbortController();
    const abort = () => own.abort();
    c.signal.addEventListener("abort", abort);
    c.stopHistogram = () => {
      queue.cancel(key, "drilldown");
      own.abort();
    };
    try {
      const breakdown = c.input.histogramBreakdown?.field ? c.input.histogramBreakdown : null;
      const data = await c.schedule(
        () =>
          search(
            c,
            buildHistogramSql(
              c.input.streamName,
              c.input.timestampColumn,
              c.sides,
              c.input.range,
              breakdown?.field ?? null,
            ),
            c.input.range,
            own.signal,
            false,
          ),
        { key },
      );
      if (!latest()) return;
      const interval = parseHistogramInterval(data);
      c.histogramField = breakdown?.field ?? null;
      state.value.histogramInterval = interval;
      const hits = hitsOf(data);
      // A full LIMIT may have cut rows, so its sum is no total and a count query gives it instead.
      const cut = hits.length >= histogramRowLimit(c.input.range, breakdown !== null);
      if (breakdown) {
        const parsed = parseBreakdownHistogram(hits);
        state.value.histogramSeries = parsed.series;
        state.value.histogram = fillHistogram(parsed.buckets, c.input.range, interval);
        settleHistogram(c, cut ? null : parsed.buckets);
      } else {
        const buckets = parseHistogram(hits);
        state.value.histogramSeries = undefined;
        state.value.histogram = fillHistogram(buckets, c.input.range, interval);
        settleHistogram(c, cut ? null : buckets);
      }
    } catch (err) {
      if (latest()) {
        fail(c, err);
        settleHistogram(c, null);
      }
    } finally {
      c.signal.removeEventListener("abort", abort);
      if (latest()) {
        c.stopHistogram = null;
        state.value.histogramLoading = false;
      }
    }
  };

  /** Keeps a cached run's strip in step with the breakdown it was last drawn for. */
  const syncHistogramCache = (c: RunContext) => {
    const entry = c.cacheKey === undefined ? undefined : analysisCache.get(c.cacheKey);
    if (!entry || c.cacheKey === undefined) return;
    analysisCache.set(c.cacheKey, {
      ...entry,
      snapshot: {
        ...entry.snapshot,
        histogram: state.value.histogram,
        histogramSeries: state.value.histogramSeries,
        histogramInterval: state.value.histogramInterval,
        histogramField: c.histogramField,
      },
    });
  };

  /** The page's breakdown arrives with its search results; only the histogram depends on it, so only it reruns. */
  const setHistogramBreakdown = (breakdown: { field: string } | null) => {
    const c = ctx;
    const field = breakdown?.field ?? null;
    if (!c || (c.input.histogramBreakdown?.field ?? null) === field) return;
    c.input = { ...c.input, histogramBreakdown: breakdown };
    state.value.histogramLoading = true;
    void runHistogram(c).then(() => syncHistogramCache(c));
  };

  /** The page's histogram usually lands after the run started; when it is this run's query it replaces the run's own. */
  const setPageHistogram = (page: DrillDownPageHistogram | null, pending = false) => {
    const c = ctx;
    if (!c) return;
    c.input = { ...c.input, pageHistogram: page, pageHistogramPending: pending };
    // The page's breakdown comes from this very histogram, so it is taken as the run's breakdown too.
    if (page !== null && page.streamName === c.input.streamName) {
      c.input = {
        ...c.input,
        histogramBreakdown: page.breakdownField ? { field: page.breakdownField } : null,
      };
    }
    const match = matchingPageHistogram(c);
    if (match) {
      c.histogramDeferred = false;
      adoptPageHistogram(c, match);
      syncHistogramCache(c);
      return;
    }
    // The page settled without this run's histogram, so the run fetches its own, once.
    if (c.histogramDeferred && !pending) void runHistogram(c).then(() => syncHistogramCache(c));
  };

  /** Side totals the first landed query carried; later queries never overwrite them mid-run. */
  const setTotals = (c: RunContext, counts: number[]) => {
    counts.forEach((n, i) => {
      if (n === 0) c.emptySides.add(c.sideKeys[i]);
    });
    if (c.totalsSet) return;
    c.totalsSet = true;
    state.value.selectionTotal = counts[0] ?? 0;
    state.value.selectionEmpty = (counts[0] ?? 0) === 0;
    if (c.comparing) {
      state.value.baselineTotal = counts[1] ?? 0;
      state.value.baselineEmpty = (counts[1] ?? 0) === 0;
    }
  };

  const histogramTotal = (c: RunContext): Promise<number | null> => {
    if (c.histogramTotal !== null) return Promise.resolve(c.histogramTotal);
    if (c.histogramFailed || c.signal.aborted) return Promise.resolve(null);
    const waiting = new Promise<number | null>((resolve) => {
      c.histogramWaiters.push(resolve);
      c.signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    // A Cancel query stopped the histogram, so a panel woken afterwards asks for it again.
    if (!state.value.histogramLoading && !c.histogramDeferred && c.stopHistogram === null) {
      state.value.histogramLoading = true;
      void runHistogram(c).then(() => syncHistogramCache(c));
    }
    return waiting;
  };

  // Not comparing, the one side is the histogram's own rows, so its buckets add up to the total.
  const fetchTotals = async (c: RunContext): Promise<number[]> => {
    // Comparing gets here only for a selection whose baseline lies outside the range; only a count knows it.
    const fromHistogram = c.comparing ? null : await histogramTotal(c);
    if (isStale(c)) throw new StaleRunError();
    const total =
      fromHistogram ??
      (await c.schedule(async () => {
        const hits = await query(c, buildSideCountSql(c.input.streamName, c.sides, "selection"));
        return toNumber(hits[0]?.n) ?? 0;
      }));
    if (isStale(c)) throw new StaleRunError();
    const counts = c.comparing ? [total, 0] : [total];
    setTotals(c, counts);
    return counts;
  };

  const ensureTotals = (c: RunContext): Promise<number[]> => {
    if (c.totalsSet) {
      const known = [state.value.selectionTotal ?? 0, state.value.baselineTotal ?? 0];
      return Promise.resolve(known.slice(0, c.sideKeys.length));
    }
    if (c.totalsLoading) return c.totalsLoading;
    const loading = fetchTotals(c);
    c.totalsLoading = loading;
    // A failed count is dropped, so a field's Retry asks again.
    loading.catch(() => {
      if (c.totalsLoading === loading) c.totalsLoading = null;
    });
    return loading;
  };

  /** Comparing: one query per field carrying both sides and their totals, so a field costs one request. */
  const compareStats = async (
    c: RunContext,
    f: DrillDownCandidate,
    priority: number,
  ): Promise<{ sel: SideFieldStats; base: SideFieldStats | null }> => {
    const stream = c.input.streamName;
    const numeric = f.kind === "numeric";
    const sideSql = (side: DrillDownSideKey) =>
      numeric
        ? buildNumericStatsSql(stream, f.name, c.sides, side)
        : buildValuesSql(stream, f.name, c.input.timestampColumn, c.sides, side);
    const stats = (side: DrillDownSideKey, rows: Hit[]) =>
      numeric
        ? parseSideBatch(rows[0], [f]).stats[f.name]
        : parseValueRows(rows, sideTotal(c, side) ?? 0);
    return c.schedule(
      async () => {
        // Queued before an earlier field found a side empty; then only the other side is asked.
        if (anySideEmpty(c)) {
          const live = c.sideKeys.find((side) => sideTotal(c, side) !== 0);
          const rows = live === undefined ? [] : await query(c, sideSql(live));
          const of = (side: DrillDownSideKey) => stats(side, side === live ? rows : []);
          return { sel: of("selection"), base: of("baseline") };
        }
        const sql = numeric
          ? buildNumericStatsCompareSql(stream, f.name, c.sides)
          : buildValuesCompareSql(stream, f.name, c.input.timestampColumn, c.sides);
        const rows = await query(c, sql);
        const both = numeric
          ? {
              selection: stats("selection", splitSeries(rows).selection),
              baseline: stats("baseline", splitSeries(rows).baseline),
            }
          : parseValueCompareRows(rows);
        // Set before this slot frees, so a field query starting next already knows an empty side.
        setTotals(c, [both.selection.n, both.baseline.n]);
        return { sel: both.selection, base: both.baseline };
      },
      { priority },
    );
  };

  /** Logs: one query per field; with one side known empty, only the other side is asked. */
  const exactStats = async (
    c: RunContext,
    f: DrillDownCandidate,
    priority: number,
  ): Promise<{ sel: SideFieldStats; base: SideFieldStats | null }> => {
    if (c.comparing && !anySideEmpty(c)) return compareStats(c, f, priority);
    const stream = c.input.streamName;
    const [totals, results] = await Promise.all([
      ensureTotals(c),
      runSides(
        c,
        (side) =>
          f.kind === "numeric"
            ? buildNumericStatsSql(stream, f.name, c.sides, side)
            : buildValuesSql(stream, f.name, c.input.timestampColumn, c.sides, side),
        { priority },
      ),
    ]);
    const stats = (i: number) =>
      f.kind === "numeric"
        ? parseSideBatch(results[i]?.[0], [f]).stats[f.name]
        : parseValueRows(results[i] ?? [], totals[i] ?? 0);
    return { sel: stats(0), base: c.comparing ? stats(1) : null };
  };

  /** Each side's stats for a batch: sampled for traces, exact aggregates for logs. */
  const batchStats = async (
    c: RunContext,
    batch: DrillDownCandidate[],
    priority: number,
  ): Promise<{
    sel: Record<string, SideFieldStats>;
    base: Record<string, SideFieldStats> | null;
  }> => {
    if (usesSampling(c.input.streamType)) {
      const set = await ensureSamples(c);
      if (isStale(c)) throw new StaleRunError();
      const stats = (rows: Hit[]) =>
        Object.fromEntries(batch.map((f) => [f.name, sampleFieldStats(rows, f.name, f.kind)]));
      return { sel: stats(set.selection), base: c.comparing ? stats(set.baseline) : null };
    }
    const each = await Promise.all(batch.map((f) => exactStats(c, f, priority)));
    const sel: Record<string, SideFieldStats> = {};
    const base: Record<string, SideFieldStats> = {};
    batch.forEach((f, i) => {
      sel[f.name] = each[i].sel;
      const b = each[i].base;
      if (b) base[f.name] = b;
    });
    return { sel, base: c.comparing ? base : null };
  };

  const scoreInto = async (
    c: RunContext,
    batch: DrillDownCandidate[],
    priority: number = PRIORITY.VISIBLE,
  ): Promise<DrillDownRow[]> => {
    const { sel, base } = await batchStats(c, batch, priority);
    return batch.map((f) => {
      const s = sel[f.name];
      const b = base ? base[f.name] : null;
      const fresh = buildRow(f, s, b);
      const old = c.stale.get(f.name);
      // Old bins stay on screen until loadBins replaces them, so a refresh never blanks a chart.
      const row =
        old && old.kind === "numeric" && fresh.kind === "numeric" && old.bins.length > 0
          ? { ...fresh, bins: old.bins }
          : fresh;
      c.rows.set(f.name, row);
      if (f.kind === "numeric") c.numeric.set(f.name, { selection: s, baseline: b });
      else c.distinct.set(f.name, s.topk.length);
      return row;
    });
  };

  /** Resolves with the batch's error, if any, so a run can tell when nothing scored. */
  const scoreBatch = async (
    c: RunContext,
    batch: DrillDownCandidate[],
    priority: number = PRIORITY.VISIBLE,
  ): Promise<unknown> => {
    try {
      await scoreInto(c, batch, priority);
      return null;
    } catch (err) {
      failFields(
        c,
        batch.map((f) => f.name),
        err,
      );
      return err;
    } finally {
      if (!isStale(c)) {
        state.value.pendingFields = Math.max(0, state.value.pendingFields - batch.length);
        publishRows(c);
      }
    }
  };

  const runTogether = async (c: RunContext) => {
    const pairs = pickTogetherPairs(
      state.value.rows,
      (field) => c.candidates.get(field)?.numericType ?? false,
    );
    if (pairs.length < 2 || anySideEmpty(c)) return;
    c.togetherDone = true;
    if (usesSampling(c.input.streamType)) {
      const set = c.samples;
      if (!set) return;
      state.value.together = evaluateTogether(
        pairs,
        countTogether(set.selection, pairs),
        set.selection.length,
        countTogether(set.baseline, pairs),
        set.baseline.length,
      );
      return;
    }
    try {
      const rows = await c.schedule(
        () => query(c, buildTogetherCompareSql(c.input.streamName, pairs, c.sides)),
        { priority: PRIORITY.BACKGROUND },
      );
      const split = splitSeries(rows);
      state.value.together = evaluateTogether(
        pairs,
        toNumber(split.selection[0]?.n) ?? 0,
        state.value.selectionTotal ?? 0,
        toNumber(split.baseline[0]?.n) ?? 0,
        state.value.baselineTotal ?? 0,
      );
    } catch {
      // Together is a bonus finding; its failure must not mask the ranked rows.
    }
  };

  const fetchPatterns = async (c: RunContext, side: DrillDownSideKey) => {
    if (isStale(c) || c.signal.aborted) throw new StaleRunError();
    const res = await patternsService.extractPatterns({
      org_identifier: c.input.org,
      stream_name: c.input.streamName,
      // size -1 lets the backend pick its sampling size, as the Patterns tab does.
      query: requestBody(c, buildPatternsSql(c.input.streamName, c.sides, side), {
        quick_mode: false,
      }),
      signal: c.signal,
    });
    if (isStale(c)) throw new StaleRunError();
    return parsePatternsResponse(res?.data);
  };

  const runPatterns = async (c: RunContext) => {
    try {
      // The patterns service only understands log streams; traces answer 500 on their span columns.
      if (anySideEmpty(c) || c.input.streamType === "traces") return;
      const [sel, base] = await Promise.all(
        c.sideKeys.map((side) =>
          c.schedule(() => fetchPatterns(c, side), { priority: PRIORITY.BACKGROUND }),
        ),
      );
      if (isStale(c) || !sel || !base) return;
      const row = buildPatternsRow(sel, base);
      if (!row) return;
      c.rows.set(PATTERNS_FIELD, row);
      publishRows(c);
      syncCache(c.cacheKey, c.rows, c.distinct, c.numeric);
    } catch {
      // Patterns are an optional dimension; a failure must not mask the field rows.
    } finally {
      // Its panel leaves the grid when nothing came of it; a Cancel query keeps it waiting instead.
      if (!isStale(c) && !c.lazy.has(PATTERNS_FIELD)) {
        c.patternsSlot = false;
        publishLazy(c);
      }
    }
  };

  // Checked fields hide every other panel, so the patterns panel could never come on screen.
  const patternsWanted = (c: RunContext) =>
    c.comparing && !usesSampling(c.input.streamType) && c.input.pinned.length === 0;

  /** Extracts patterns only once their panel is on screen and the field panels have scored. */
  const wakePatterns = (c: RunContext): Promise<void> => {
    if (!c.scoringDone || !c.lazy.has(PATTERNS_FIELD) || !visible?.has(PATTERNS_FIELD)) {
      return Promise.resolve();
    }
    c.lazy.delete(PATTERNS_FIELD);
    publishLazy(c);
    return runPatterns(c);
  };

  const timeText = (input: DrillDownAnalysisInput) => {
    const tz = store?.state?.timezone || "UTC";
    const day = (us: number) => timestampToTimezoneDate(us / 1000, tz, "yyyy-MM-dd");
    const format = day(input.range.start) === day(input.range.end) ? "HH:mm" : "MM-dd HH:mm";
    return (us: number) => timestampToTimezoneDate(us / 1000, tz, format);
  };

  const ruleState = (
    input: DrillDownAnalysisInput,
    sides: DrillDownSides,
    slowThreshold: number | null,
  ) => {
    const slowField = detectSlowField(input.fields);
    const pendingSlow = sides.mode === "none" && needsSlowThreshold(input);
    const windowed = sides.mode === "brush" || sides.mode === "custom";
    // The chip names the windows the queries scan, which stop at the page range.
    const scanned = selectionInRange(input.selection, input.range);
    const before =
      windowed && input.baselineMode === "before"
        ? beforeWindow(scanned ?? input.range, input.range)
        : null;
    return describeRules({
      mode: pendingSlow ? "slow" : sides.mode,
      range: input.range,
      selection: scanned,
      recentMid: recentSplit(input.range).mid,
      baseFilter: input.baseFilter,
      errorText: detectErrorRule(input.fields, input.streamType)?.text ?? null,
      slowField,
      slowThreshold,
      slowUnit: slowField === null ? null : durationUnit(slowField, input.streamType),
      customLabel: input.customSelection?.label ?? null,
      before,
      baselineMode: input.baselineMode ?? "rest",
      time: timeText(input),
      words: {
        everythingElse: gt("drillDown.rule.everythingElse"),
        notMatching: gt("drillDown.rule.notMatching"),
        faster90: gt("drillDown.rule.faster90"),
        restOfRange: gt("drillDown.rule.restOfRange"),
        beforeSelection: (range: string) => gt("drillDown.rule.beforeSelection", { range }),
        beforeRange: gt("drillDown.rule.beforeRange"),
      },
    });
  };

  const applySides = (c: RunContext, sides: DrillDownSides) => {
    c.sides = sides;
    c.comparing = sides.mode !== "none";
    c.sideKeys = c.comparing ? ["selection", "baseline"] : ["selection"];
    state.value.sides = sides;
    state.value.comparing = c.comparing;
    state.value.rule = ruleState(c.input, sides, state.value.slowThreshold ?? null).rule;
  };

  /** Resolves false when scoring must not start. */
  const prepareSides = async (c: RunContext): Promise<boolean> => {
    if (!needsSlowThreshold(c.input)) return true;
    const field = detectSlowField(c.input.fields) ?? "";
    try {
      const hits = await c.schedule(() =>
        query(c, buildSlowThresholdSql(c.input.streamName, field, c.input.baseFilter.trim())),
      );
      const threshold = toNumber(hits[0]?.p);
      state.value.slowThreshold = threshold;
      if (threshold === null) {
        state.value.slowEmpty = true;
        state.value.pendingFields = 0;
        return false;
      }
      applySides(c, buildSides(c.input, threshold));
      return true;
    } catch (err) {
      fail(c, err);
      if (!isStale(c)) state.value.pendingFields = 0;
      return false;
    }
  };

  const runScoring = async (c: RunContext) => {
    c.sidesStarted = true;
    if (!(await prepareSides(c)) || isStale(c)) return;
    c.sidesReady = true;
    const prev = lastFinished !== null && lastFinished.scope === scopeKey(c) ? lastFinished : null;
    if (patternsWanted(c) && !prev?.patterns) {
      c.patternsSlot = true;
      c.lazy.add(PATTERNS_FIELD);
    }
    // Panels reported on screen while the sides were pending query now.
    for (const field of [...c.lazy]) {
      if (field !== PATTERNS_FIELD && visible?.has(field)) c.lazy.delete(field);
    }
    publishLazy(c);
    // One field per batch, so each panel renders as soon as its own queries return.
    const now = [...c.candidates.values()].filter((f) => !c.lazy.has(f.name));
    const errors = await Promise.all(now.map((f) => scoreBatch(c, [f])));
    if (isStale(c)) return;
    const firstError = errors.find((e) => e !== null);
    if (firstError !== undefined && c.rows.size === 0) fail(c, firstError);
    c.scoringDone = true;
    // Fields the previous run scored on request are scored again so their panels stay.
    const carried = [...c.extras].filter((f) => !c.rows.has(f) && !c.lazy.has(f));
    const refreshBins = [...c.stale.values()]
      .filter(
        (r) =>
          !c.lazy.has(r.field) &&
          r.kind === "numeric" &&
          r.bins.length > 0 &&
          c.rows.get(r.field)?.kind === "numeric",
      )
      .map((r) => r.field);
    c.stale = new Map([...c.stale].filter(([field]) => c.lazy.has(field)));
    publishRows(c);
    if (ctx === c) refreshBins.forEach((f) => loadBins(f));
    carried.forEach((f) => c.deferred.add(f));
    const deferred = [...c.deferred];
    c.deferred.clear();
    const again = [...c.rescore];
    c.rescore.clear();
    const extra = Promise.all([scoreExtra(c, deferred), ...again.map((f) => rescoreNow(c, f))]);
    if (!c.comparing) {
      await extra;
      return;
    }
    // A sampled run's Seen together comes from its own sample, never a previous one's.
    const reuseTogether =
      prev?.together && !usesSampling(c.input.streamType) ? prev.together : null;
    if (prev?.patterns) {
      c.rows.set(PATTERNS_FIELD, prev.patterns);
      publishRows(c);
    }
    if (reuseTogether) state.value.together = reuseTogether;
    await Promise.all([extra, reuseTogether ? Promise.resolve() : runTogether(c), wakePatterns(c)]);
  };

  const finish = (c: RunContext) => {
    runId++;
    state.value.runId = runId;
    lastFinished = {
      scope: scopeKey(c),
      patterns: c.rows.get(PATTERNS_FIELD) ?? null,
      together: state.value.together,
    };
  };

  const kindOverrides = (input: DrillDownAnalysisInput): Record<string, FieldChartKind> =>
    input.kindOverrides ??
    readFieldChartOverrides({
      org: input.org,
      streamType: input.streamType,
      stream: input.streamName,
    });

  const candidateOptions = (input: DrillDownAnalysisInput) => ({
    timestampColumn: input.timestampColumn || "_timestamp",
    allFieldsName: store?.state?.zoConfig?.all_fields_name,
    kindOverrides: kindOverrides(input),
    streamType: input.streamType,
  });

  const candidateIdentity = (input: DrillDownAnalysisInput): string =>
    JSON.stringify(
      selectCandidateFields(input.fields, input.samples, [], candidateOptions(input)).map((f) => [
        f.name,
        f.kind,
        f.numericType,
      ]),
    );

  // A stale run's fields were already cleared by the run or cancel that replaced it.
  const markRescoring = (c: RunContext, names: string[], on: boolean) => {
    if (isStale(c)) return;
    const current = new Set(state.value.rescoringFields ?? []);
    names.forEach((n) => (on ? current.add(n) : current.delete(n)));
    state.value.rescoringFields = [...current];
  };

  /** Scores fields outside the ranked set and appends them without reordering existing rows. */
  const scoreExtra = async (c: RunContext, names: string[]) => {
    const wanted = [...new Set(names)].filter(
      (n) => n !== "" && n !== PATTERNS_FIELD && !c.rows.has(n),
    );
    if (wanted.length === 0) return;
    wanted.forEach((f) => c.extras.add(f));
    const pinned = new Set(c.input.pinned);
    const built = selectCandidateFields(
      c.input.fields,
      c.input.samples,
      wanted,
      candidateOptions(c.input),
    ).slice(0, wanted.length);
    const fresh = built.map((f) => {
      const known = c.candidates.get(f.name);
      const cand = { ...(known ?? f), pinned: pinned.has(f.name) };
      c.candidates.set(f.name, cand);
      return cand;
    });
    await Promise.all(
      fresh.map(async (f) => {
        const batch = [f];
        const names = batch.map((f) => f.name);
        markRescoring(c, names, true);
        try {
          const rows = await scoreInto(c, batch);
          if (isStale(c)) return;
          const shown = new Set(state.value.rows.map((r) => r.field));
          state.value.rows = [...state.value.rows, ...rows.filter((r) => !shown.has(r.field))];
          syncCache(c.cacheKey, c.rows, c.distinct, c.numeric);
        } catch (err) {
          failFields(c, names, err);
        } finally {
          markRescoring(c, names, false);
        }
      }),
    );
  };

  /** Replaces the row in place so a chart toggle never moves the panel. */
  const rescoreNow = async (c: RunContext, field: string) => {
    const [built] = selectCandidateFields(
      c.input.fields,
      c.input.samples,
      [field],
      candidateOptions(c.input),
    );
    if (!built || built.name !== field) return;
    const known = c.candidates.get(field);
    if (c.rows.get(field)?.kind === built.kind) return;
    const cand = { ...(known ?? built), kind: built.kind, pinned: c.input.pinned.includes(field) };
    c.candidates.set(field, cand);
    c.binsRequested.delete(field);
    c.numeric.delete(field);
    c.distinct.delete(field);
    // The entry was written for the old kind, so replaying it would undo the toggle.
    if (c.cacheKey !== undefined) analysisCache.delete(c.cacheKey);
    clearFieldError(field);
    markRescoring(c, [field], true);
    try {
      const [row] = await scoreInto(c, [cand]);
      if (isStale(c) || !row) return;
      const shown = state.value.rows.some((r) => r.field === field);
      state.value.rows = shown
        ? state.value.rows.map((r) => (r.field === field ? row : r))
        : [...state.value.rows, row];
    } catch (err) {
      failFields(c, [field], err);
    } finally {
      markRescoring(c, [field], false);
    }
  };

  const rescoreField = (field: string) => {
    const c = ctx;
    if (!c || field === "" || field === PATTERNS_FIELD) return;
    // The chart choice lives in the shared store, so the toggle that just changed it is read here.
    c.input = {
      ...c.input,
      kindOverrides: readFieldChartOverrides({
        org: c.input.org,
        streamType: c.input.streamType,
        stream: c.input.streamName,
      }),
    };
    if (!c.scoringDone) {
      c.rescore.add(field);
      return;
    }
    void rescoreNow(c, field);
  };

  const scoreFields = (fields: string[]) => {
    const c = ctx;
    if (!c) return;
    // A checked logs field gets its panel now and its queries once that panel is on screen.
    if (!usesSampling(c.input.streamType)) {
      const wanted = [...new Set(fields)].filter(
        (f) => f !== "" && f !== PATTERNS_FIELD && !c.rows.has(f),
      );
      wanted.forEach((f) => {
        c.extras.add(f);
        c.lazy.add(f);
      });
      publishLazy(c);
      wakeLazy(c, [...(visible ?? [])]);
      return;
    }
    if (!c.scoringDone) {
      fields.forEach((f) => c.deferred.add(f));
      resumeSides(c);
      return;
    }
    void scoreExtra(c, fields);
  };

  const remaining = (c: RunContext) =>
    c.backlog.filter((f) => !c.rows.has(f.name) && !c.candidates.has(f.name)).length;

  /** Moves the next unscored backlog fields into the candidates and returns them. */
  const takeBacklog = (c: RunContext, count: number): DrillDownCandidate[] => {
    const out: DrillDownCandidate[] = [];
    while (out.length < count && c.backlog.length > 0) {
      const f = c.backlog.shift();
      if (!f || c.rows.has(f.name) || c.candidates.has(f.name)) continue;
      c.candidates.set(f.name, f);
      out.push(f);
    }
    c.loaded += out.length;
    return out;
  };

  const newContext = (input: DrillDownAnalysisInput, base?: RunContext): RunContext => {
    controller?.abort();
    // Queued work belongs to the view being left; nothing of it may still be sent.
    queue.cancelAll();
    controller = new AbortController();
    const sides = base ? base.sides : buildSides(input);
    const comparing = sides.mode !== "none";
    // With fields checked the grid shows exactly those, so nothing else is a candidate.
    const candidates = base
      ? base.candidates
      : new Map(
          selectCandidateFields(input.fields, input.samples, input.pinned, {
            ...candidateOptions(input),
            limit: input.pinned.length > 0 ? input.pinned.length : FIRST_PAGE,
          }).map((c) => [c.name, c]),
        );
    const backlog = base
      ? base.backlog
      : selectCandidateFields(input.fields, input.samples, input.pinned, {
          ...candidateOptions(input),
          limit: Infinity,
        }).filter((f) => !candidates.has(f.name));
    return {
      gen: ++generation,
      input,
      sides,
      backlog,
      loaded: base ? base.loaded : 0,
      comparing,
      sideKeys: comparing ? ["selection", "baseline"] : ["selection"],
      signal: controller.signal,
      schedule: <T>(task: () => Promise<T>, opts: ScheduleOptions = {}) =>
        queue.run<T>(
          opts.key ?? `${generation}:${++jobSeq}`,
          opts.priority ?? PRIORITY.VISIBLE,
          () => task(),
          { owner: "drilldown", cache: false },
        ),
      binsJobs: new Map(),
      samples: base ? base.samples : null,
      samplesLoading: null,
      totalsLoading: null,
      histogramTotal: base ? base.histogramTotal : null,
      histogramFailed: base ? base.histogramFailed : false,
      histogramWaiters: [],
      patternsSlot: base ? base.patternsSlot : false,
      emptySides: base ? base.emptySides : new Set(),
      lazy: base ? base.lazy : new Set(),
      sidesReady: base ? base.sidesReady : false,
      sidesStarted: false,
      togetherDone: base ? base.togetherDone : false,
      candidates,
      rows: base ? base.rows : new Map(),
      distinct: base ? base.distinct : new Map(),
      numeric: base ? base.numeric : new Map(),
      binsRequested: base ? base.binsRequested : new Set(),
      candidateKey: base ? base.candidateKey : candidateIdentity(input),
      cacheKey: base?.cacheKey,
      // A cancel before the sides were ready leaves the run unscored, so resuming must score it.
      scoringDone: base !== undefined && base.sidesReady,
      deferred: new Set(),
      rescore: new Set(),
      stale: base ? base.stale : new Map(),
      extras: base ? base.extras : new Set(),
      totalsSet: base ? base.totalsSet : false,
      histogramGen: 0,
      histogramField: base ? base.histogramField : null,
      stopHistogram: null,
    };
  };

  const restore = (c: RunContext, key: string, entry: CacheEntry) => {
    applySides(c, entry.snapshot.sides);
    const pinned = new Set(c.input.pinned);
    for (const [field, row] of entry.rows) {
      const isPinned = field !== PATTERNS_FIELD && pinned.has(field);
      c.rows.set(field, { ...row, binsLoading: false, pinned: isPinned });
      if (row.bins.length > 0) c.binsRequested.add(field);
    }
    entry.distinct.forEach((v, k) => c.distinct.set(k, v));
    entry.numeric.forEach((v, k) => c.numeric.set(k, v));
    c.samples = entry.samples;
    // Totals are restored with the snapshot, so a field scored later never counts the sides again.
    c.totalsSet = entry.snapshot.selectionTotal !== null;
    state.value = {
      ...state.value,
      ...entry.snapshot,
      histogramLoading: false,
      pendingFields: 0,
    };
    state.value.rule = ruleState(c.input, c.sides, entry.snapshot.slowThreshold).rule;
    state.value.remainingFields = remaining(c);
    state.value.selectionEmpty = entry.snapshot.selectionTotal === 0;
    state.value.baselineEmpty = entry.snapshot.comparing && entry.snapshot.baselineTotal === 0;
    // Patterns not yet extracted when the run was cached wait for their panel again.
    if (patternsWanted(c) && !entry.rows.has(PATTERNS_FIELD)) {
      c.patternsSlot = true;
      c.lazy.add(PATTERNS_FIELD);
    }
    // Panels that were off screen when the run was cached query once they scroll into view; pins score below.
    if (!usesSampling(c.input.streamType)) {
      for (const field of c.candidates.keys()) {
        if (!c.rows.has(field) && !pinned.has(field)) c.lazy.add(field);
      }
    }
    c.togetherDone = entry.snapshot.togetherDone;
    publishLazy(c);
    publishRows(c);
    c.scoringDone = true;
    c.sidesReady = true;
    finish(c);
    void scoreExtra(c, c.input.pinned);
    if (visible) wakeLazy(c, [...visible]);
  };

  const run = (input: DrillDownAnalysisInput) => {
    const prevCtx = ctx;
    const prevState = state.value;
    const c = newContext(input);
    ctx = c;
    const key = cacheKey(c);
    c.cacheKey = key;
    // A refresh of the same scope keeps the last answer visible while the new one streams in.
    const refresh = prevCtx !== null && viewKey(prevCtx) === viewKey(c);
    if (refresh && prevCtx) takeBacklog(c, prevCtx.loaded);
    const slowField = detectSlowField(input.fields);
    const rules = ruleState(input, c.sides, null);
    state.value = {
      sides: c.sides,
      // A pending slow threshold still ends in a comparison, so the UI should not flash browse mode.
      comparing: c.comparing || needsSlowThreshold(input),
      histogram: refresh ? prevState.histogram : [],
      histogramSeries: refresh ? prevState.histogramSeries : undefined,
      histogramInterval: refresh ? prevState.histogramInterval : null,
      histogramLoading: true,
      rows: refresh ? prevState.rows : [],
      pendingFields: c.candidates.size,
      remainingFields: remaining(c),
      preRank: [...c.candidates.keys(), ...c.backlog.map((f) => f.name)],
      together: refresh ? prevState.together : null,
      selectionTotal: refresh ? prevState.selectionTotal : null,
      baselineTotal: c.sides.baselineOutOfRange ? 0 : refresh ? prevState.baselineTotal : null,
      errorsPresetAvailable: detectErrorRule(input.fields, input.streamType) !== null,
      slowPresetAvailable: slowField !== null,
      slowPresetField: slowField,
      slowThreshold: null,
      slowEmpty: false,
      rule: rules.rule,
      presetRules: rules.presetRules,
      rescoringFields: [],
      lazyFields: [],
      candidateFields: [],
      errorDetail: null,
      fieldErrors: {},
      selectionEmpty: refresh ? (prevState.selectionEmpty ?? false) : false,
      sample: refresh ? (prevState.sample ?? null) : null,
      baselineEmpty: c.sides.baselineOutOfRange === true,
      runId,
      error: null,
    };
    const cached = readCache(key);
    if (cached) {
      restore(c, key, cached);
      // The cached strip was drawn for another breakdown; only the histogram needs fetching again.
      if (cached.snapshot.histogramField !== (input.histogramBreakdown?.field ?? null)) {
        state.value.histogramLoading = true;
        void runHistogram(c).then(() => syncHistogramCache(c));
      }
      return;
    }
    if (refresh && prevCtx) {
      for (const [field, row] of [...prevCtx.stale, ...prevCtx.rows]) {
        c.stale.set(field, { ...row, binsLoading: false });
      }
      prevCtx.extras.forEach((f) => c.extras.add(f));
    }
    // Like dashboard panels: a logs field queries only once its panel is on screen.
    if (!usesSampling(input.streamType)) {
      for (const field of [...c.candidates.keys(), ...c.extras]) {
        if (!visible?.has(field)) c.lazy.add(field);
      }
      state.value.pendingFields = [...c.candidates.keys()].filter((f) => !c.lazy.has(f)).length;
      publishLazy(c);
    }
    void Promise.all([runHistogram(c), runScoring(c)]).then(() => {
      if (isStale(c)) return;
      finish(c);
      // A partly failed run must not be replayed; fields still off screen are re-marked lazy on restore.
      if (state.value.error !== null || Object.keys(state.value.fieldErrors ?? {}).length > 0) {
        return;
      }
      writeCache(key, {
        at: Date.now(),
        snapshot: {
          histogram: state.value.histogram,
          histogramSeries: state.value.histogramSeries,
          histogramInterval: state.value.histogramInterval,
          together: state.value.together,
          selectionTotal: state.value.selectionTotal,
          baselineTotal: state.value.baselineTotal,
          sides: c.sides,
          comparing: c.comparing,
          slowThreshold: state.value.slowThreshold ?? null,
          slowEmpty: state.value.slowEmpty ?? false,
          histogramField: c.histogramField,
          togetherDone: c.togetherDone,
          sample: state.value.sample ?? null,
        },
        // Copies, so later bins, rescores and refreshes never edit what a restore replays.
        rows: new Map(c.rows),
        samples: c.samples,
        distinct: new Map(c.distinct),
        numeric: new Map(c.numeric),
      });
    });
  };

  const cancel = () => {
    if (!ctx) {
      controller?.abort();
      return;
    }
    // Keeps scored rows usable so lazily loaded bins can still be fetched after a cancel.
    const c = newContext(ctx.input, ctx);
    for (const [field, row] of c.rows) {
      if (row.binsLoading) {
        c.rows.set(field, { ...row, binsLoading: false });
        c.binsRequested.delete(field);
      }
    }
    ctx = c;
    // Panels whose queries the cancel stopped wait to be woken again, by Load more or a scroll.
    if (!usesSampling(c.input.streamType)) {
      for (const field of c.candidates.keys()) if (!c.rows.has(field)) c.lazy.add(field);
      if (c.patternsSlot && !c.rows.has(PATTERNS_FIELD)) c.lazy.add(PATTERNS_FIELD);
      publishLazy(c);
    }
    state.value.pendingFields = 0;
    state.value.histogramLoading = false;
    state.value.rescoringFields = [];
    publishRows(c);
  };

  const patchRow = (c: RunContext, field: string, patch: Partial<DrillDownRow>) => {
    const row = c.rows.get(field);
    if (!row) return;
    const next = { ...row, ...patch };
    c.rows.set(field, next);
    // In-place so bins loading in never reshuffles the visible order.
    state.value.rows = state.value.rows.map((r) => (r.field === field ? next : r));
  };

  // Byte counts are whole even when the schema stores them as floats.
  const wholeValues = (c: RunContext, field: string): boolean => {
    const cand = c.candidates.get(field);
    return cand?.integerType === true || cand?.unit === "bytes";
  };

  const loadBins = (field: string) => {
    const c = ctx;
    if (!c) return;
    const row = c.rows.get(field);
    if (!row || row.kind !== "numeric" || c.binsRequested.has(field)) return;
    c.binsRequested.add(field);
    const stats = c.numeric.get(field);
    const sides = stats
      ? [stats.selection, ...(stats.baseline ? [stats.baseline] : [])].filter((s) => s.n > 0)
      : [];
    const spec = computeBinSpec(
      sides.map((s) => ({ min: s.min, max: s.max, p99: s.p99 })),
      wholeValues(c, field),
    );
    if (!stats || !spec) {
      patchRow(c, field, { bins: [], binsLoading: false });
      return;
    }
    if (spec.count <= 1) {
      // Every value is the same, so the field's coverage already is the one bin's share.
      const at = binEdgeValue(spec, spec.lo);
      const bins = [
        {
          from: at,
          to: at,
          selectionShare: stats.selection.coverage,
          baselineShare: stats.baseline?.coverage ?? 0,
          openStart: true,
          openEnd: true,
        },
      ];
      patchRow(c, field, {
        bins: withFieldShares(bins, stats.selection.coverage, stats.baseline?.coverage ?? 0),
        binsLoading: false,
      });
      return;
    }
    clearFieldError(field);
    if (usesSampling(c.input.streamType)) {
      const set = c.samples;
      const bins = set
        ? parseBins(
            spec,
            sampleBinCounts(set.selection, field, spec),
            sampleBinCounts(set.baseline, field, spec),
            stats.selection.n,
            stats.baseline?.n ?? 0,
            wholeValues(c, field),
          )
        : [];
      patchRow(c, field, {
        bins: withFieldShares(bins, stats.selection.coverage, stats.baseline?.coverage ?? 0),
        binsLoading: false,
      });
      syncCache(c.cacheKey, c.rows, c.distinct, c.numeric);
      return;
    }
    patchRow(c, field, { binsLoading: row.bins.length === 0 });
    const tag = `bins:${field}`;
    const bothKey = `${c.gen}:${tag}:both`;
    const both = c.comparing && !anySideEmpty(c);
    const job = {
      keys: both ? [bothKey] : c.sideKeys.map((side) => `${c.gen}:${tag}:${side}`),
      started: false,
    };
    c.binsJobs.set(field, job);
    const priority = visible === null || visible.has(field) ? PRIORITY.VISIBLE : PRIORITY.PREFETCH;
    const stream = c.input.streamName;
    // Comparing, both sides' bins come back from one query, as their stats did.
    const loading: Promise<Hit[][]> = both
      ? c
          .schedule(
            () => {
              job.started = true;
              return query(c, buildBinsCompareSql(stream, field, spec, c.sides));
            },
            { priority, key: bothKey },
          )
          .then((rows) => {
            const split = splitSeries(rows);
            return [split.selection, split.baseline];
          })
      : runSides(c, (side) => buildBinsSql(stream, field, spec, c.sides, side), {
          priority,
          tag,
          onStart: () => (job.started = true),
        });
    loading
      .then((results) => {
        if (c.binsJobs.get(field) === job) c.binsJobs.delete(field);
        if (isStale(c)) return;
        const bins = parseBins(
          spec,
          results[0] ?? [],
          results[1] ?? [],
          stats.selection.n,
          stats.baseline?.n ?? 0,
          wholeValues(c, field),
        );
        patchRow(c, field, {
          bins: withFieldShares(bins, stats.selection.coverage, stats.baseline?.coverage ?? 0),
          binsLoading: false,
        });
        syncCache(c.cacheKey, c.rows, c.distinct, c.numeric);
      })
      .catch((err: unknown) => {
        if (c.binsJobs.get(field) === job) c.binsJobs.delete(field);
        if (isStale(c)) return;
        if (isCancelled(err)) {
          // Dropped before it was sent; the panel asks again when it scrolls back in.
          c.binsRequested.delete(field);
          patchRow(c, field, { binsLoading: false });
          return;
        }
        // Stays requested: the panel would otherwise ask again on every render and loop on the error.
        patchRow(c, field, { bins: [], binsLoading: false });
        failFields(c, [field], err);
      });
  };

  if (getCurrentScope()) {
    onScopeDispose(() => {
      generation++;
      queue.cancelAll();
      controller?.abort();
    });
  }

  /** Restarts scoring of a run cancelled before its sides were ready; false once the sides are ready. */
  const resumeSides = (c: RunContext): boolean => {
    if (c.sidesReady) return false;
    if (c.sidesStarted) return true;
    state.value.pendingFields = [...c.candidates.keys()].filter(
      (f) => !c.lazy.has(f) || visible?.has(f),
    ).length;
    // The cancelled run's own completion was dropped as stale, so the resumed one reports its end.
    void runScoring(c).then(() => {
      if (!isStale(c)) finish(c);
    });
    return true;
  };

  /** Queries panels that scrolled into view, as a dashboard panel loads on view. */
  const wakeLazy = (c: RunContext, fields: string[]) => {
    if (resumeSides(c)) return;
    void wakePatterns(c);
    const wake = fields.filter((f) => f !== PATTERNS_FIELD && c.lazy.has(f));
    if (wake.length === 0) return;
    wake.forEach((f) => c.lazy.delete(f));
    publishLazy(c);
    const rebin = (f: string) => {
      const old = c.stale.get(f);
      c.stale.delete(f);
      if (old?.kind === "numeric" && old.bins.length > 0 && c.rows.get(f)?.kind === "numeric") {
        loadBins(f);
      }
    };
    const extras = wake.filter((f) => !c.candidates.has(f));
    const scored = wake.filter((f) => c.candidates.has(f));
    state.value.pendingFields += scored.length;
    const work = scored.map((f) => {
      const cand = c.candidates.get(f);
      if (!cand) return Promise.resolve();
      return scoreBatch(c, [cand]).then(() => {
        if (isStale(c)) return;
        rebin(f);
        syncCache(c.cacheKey, c.rows, c.distinct, c.numeric);
      });
    });
    if (extras.length > 0) {
      work.push(
        scoreExtra(c, extras).then(() => {
          if (isStale(c)) return;
          // Only a refreshed panel has a stale row to swap out; a new one is appended in place.
          const refreshed = extras.some((f) => c.stale.has(f));
          extras.forEach(rebin);
          if (refreshed) publishRows(c);
        }),
      );
    }
    // Seen together needs scored rows, so a run that started with none on screen works it out here once.
    void Promise.all(work).then(() => {
      if (!isStale(c) && c.comparing && !c.togetherDone) void runTogether(c);
    });
  };

  /** Panels on screen: their queued bins go first, queued bins of panels that left are dropped. */
  const setVisibleFields = (fields: string[]) => {
    visible = new Set(fields);
    const c = ctx;
    if (!c) return;
    wakeLazy(c, fields);
    for (const [field, job] of c.binsJobs) {
      if (visible.has(field)) job.keys.forEach((k) => queue.reprioritize(k, PRIORITY.VISIBLE));
      else if (!job.started) job.keys.forEach((k) => queue.cancel(k, "drilldown"));
    }
  };

  const loadMore = (count = FIRST_PAGE) => {
    const c = ctx;
    if (!c) return;
    const next = takeBacklog(c, count);
    state.value.remainingFields = remaining(c);
    if (next.length === 0) return;
    if (!usesSampling(c.input.streamType)) {
      next.forEach((f) => c.lazy.add(f.name));
      publishLazy(c);
      wakeLazy(c, [...(visible ?? [])]);
      return;
    }
    state.value.pendingFields += next.length;
    if (resumeSides(c)) return;
    next.forEach((f) => void scoreBatch(c, [f], PRIORITY.PREFETCH));
  };

  return {
    state,
    run,
    cancel,
    loadBins,
    scoreFields,
    rescoreField,
    loadMore,
    setVisibleFields,
    setHistogramBreakdown,
    setPageHistogram,
  };
}
