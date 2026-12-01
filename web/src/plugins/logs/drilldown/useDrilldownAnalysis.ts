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
import { useStore } from "vuex";
import searchService from "@/services/search";
import patternsService from "@/services/patterns";
import { b64EncodeUnicode } from "@/utils/formatters";
import { gt } from "@/types/i18n";
import { timestampToTimezoneDate } from "@/utils/timezone";
import { readFieldChartOverrides, type FieldChartKind } from "@/utils/fieldChartKind";
import {
  BATCH_SIZE,
  buildBatchSql,
  buildBinsSql,
  buildHistogramSql,
  buildPatternsSql,
  buildSides,
  buildSlowThresholdSql,
  buildTogetherSql,
  chunk,
  computeBinSpec,
  detectErrorRule,
  detectSlowField,
  needsSlowThreshold,
  recentSplit,
  selectCandidateFields,
  type DrillDownCandidate,
  type DrillDownSideKey,
} from "./drilldownSql";
import {
  PATTERNS_FIELD,
  buildPatternsRow,
  buildRow,
  describeRules,
  evaluateTogether,
  fillHistogram,
  parseBins,
  parseHistogram,
  parseHistogramInterval,
  parsePatternsResponse,
  parseSideBatch,
  pickTogetherPairs,
  rankRows,
  toNumber,
  type SideFieldStats,
} from "./drilldownScoring";
import type {
  DrillDownAnalysis,
  DrillDownAnalysisInput,
  DrillDownAnalysisState,
  DrillDownRow,
  DrillDownSides,
  DrillDownTogether,
} from "./types";

const MAX_CONCURRENT = 4;

type Hit = Record<string, unknown>;
type Schedule = <T>(task: () => Promise<T>) => Promise<T>;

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
}

interface SearchStoreState {
  zoConfig?: { sql_base64_enabled?: boolean; all_fields_name?: string };
  timezone?: string;
}

class StaleRunError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const createLimiter = (max: number): Schedule => {
  let active = 0;
  const queue: (() => void)[] = [];
  return <T>(task: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const start = () => {
        active++;
        task()
          .then(resolve, reject)
          .finally(() => {
            active--;
            queue.shift()?.();
          });
      };
      if (active < max) start();
      else queue.push(start);
    });
};

const isAbortError = (err: unknown): boolean => {
  if (err instanceof StaleRunError) return true;
  if (!isRecord(err)) return false;
  return err.name === "CanceledError" || err.name === "AbortError" || err.code === "ERR_CANCELED";
};

const errorMessage = (err: unknown): string => {
  if (isRecord(err)) {
    const data = isRecord(err.response) && isRecord(err.response.data) ? err.response.data : null;
    for (const candidate of [data?.message, data?.error, err.message]) {
      if (typeof candidate === "string" && candidate !== "") return candidate;
    }
  }
  return typeof err === "string" && err !== "" ? err : "Request failed";
};

const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 5;

interface CacheEntry {
  at: number;
  snapshot: Pick<
    DrillDownAnalysisState,
    | "histogram"
    | "histogramInterval"
    | "together"
    | "selectionTotal"
    | "baselineTotal"
    | "sides"
    | "comparing"
  > & { slowThreshold: number | null; slowEmpty: boolean };
  rows: Map<string, DrillDownRow>;
  distinct: Map<string, number>;
  numeric: RunContext["numeric"];
}

// Module scope so a remounted Drill down (Search -> Drill down) reuses finished work.
const analysisCache = new Map<string, CacheEntry>();

export const clearDrilldownCache = () => analysisCache.clear();

/** Everything that shapes a run except when it ran. */
const scopeKey = (c: RunContext): string =>
  JSON.stringify([
    c.input.org,
    c.input.streamName,
    c.input.streamType,
    c.input.baseFilter,
    c.input.selection ? [c.input.selection.start, c.input.selection.end] : null,
    c.input.preset,
    c.input.timestampColumn,
    c.candidateKey,
  ]);

const cacheKey = (c: RunContext): string =>
  JSON.stringify([scopeKey(c), c.input.range.start, c.input.range.end, c.input.runKey ?? null]);

const readCache = (key: string): CacheEntry | null => {
  const entry = analysisCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > CACHE_TTL_MS) {
    analysisCache.delete(key);
    return null;
  }
  return entry;
};

const writeCache = (key: string, entry: CacheEntry) => {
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
  error: null,
});

export function useDrilldownAnalysis(): DrillDownAnalysis {
  const store = useStore<SearchStoreState>();
  const state: Ref<DrillDownAnalysisState> = ref(emptyState());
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

  const fail = (c: RunContext, err: unknown) => {
    if (isStale(c) || isAbortError(err) || c.signal.aborted) return;
    if (state.value.error === null) state.value.error = errorMessage(err);
  };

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

  const search = async (c: RunContext, sql: string): Promise<unknown> => {
    if (isStale(c) || c.signal.aborted) throw new StaleRunError();
    const body = requestBody(c, sql);
    const res = await searchService.search({
      org_identifier: c.input.org,
      query: body,
      page_type: c.input.streamType,
      signal: c.signal,
    });
    if (isStale(c)) throw new StaleRunError();
    return res?.data;
  };

  const hitsOf = (data: unknown): Hit[] => {
    const hits = isRecord(data) ? data.hits : null;
    return Array.isArray(hits) ? hits.filter(isRecord) : [];
  };

  const query = async (c: RunContext, sql: string): Promise<Hit[]> => hitsOf(await search(c, sql));

  const runSides = (c: RunContext, build: (side: DrillDownSideKey) => string) =>
    Promise.all(c.sideKeys.map((side) => c.schedule(() => query(c, build(side)))));

  const publishRows = (c: RunContext) => {
    state.value.rows = rankRows([...c.rows.values()], c.input.pinned, c.comparing, c.distinct);
  };

  const runHistogram = async (c: RunContext) => {
    try {
      const data = await c.schedule(() =>
        search(c, buildHistogramSql(c.input.streamName, c.input.timestampColumn, c.sides)),
      );
      const interval = parseHistogramInterval(data);
      state.value.histogramInterval = interval;
      state.value.histogram = fillHistogram(parseHistogram(hitsOf(data)), c.input.range, interval);
    } catch (err) {
      fail(c, err);
    } finally {
      if (!isStale(c)) state.value.histogramLoading = false;
    }
  };

  const scoreInto = async (c: RunContext, batch: DrillDownCandidate[]): Promise<DrillDownRow[]> => {
    const results = await runSides(c, (side) =>
      buildBatchSql(c.input.streamName, batch, c.sides, side),
    );
    const sel = parseSideBatch(results[0]?.[0], batch);
    const base = c.comparing ? parseSideBatch(results[1]?.[0], batch) : null;
    if (state.value.selectionTotal === null) state.value.selectionTotal = sel.n;
    if (base && state.value.baselineTotal === null) state.value.baselineTotal = base.n;
    return batch.map((f) => {
      const s = sel.stats[f.name];
      const b = base ? base.stats[f.name] : null;
      const row = buildRow(f, s, b);
      c.rows.set(f.name, row);
      if (f.kind === "numeric") c.numeric.set(f.name, { selection: s, baseline: b });
      else c.distinct.set(f.name, s.topk.length);
      return row;
    });
  };

  const scoreBatch = async (c: RunContext, batch: DrillDownCandidate[]) => {
    try {
      await scoreInto(c, batch);
    } catch (err) {
      fail(c, err);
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
    if (pairs.length < 2) return;
    try {
      const results = await runSides(c, (side) =>
        buildTogetherSql(c.input.streamName, pairs, c.sides, side),
      );
      state.value.together = evaluateTogether(
        pairs,
        toNumber(results[0]?.[0]?.n) ?? 0,
        state.value.selectionTotal ?? 0,
        toNumber(results[1]?.[0]?.n) ?? 0,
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
      const [sel, base] = await Promise.all(
        c.sideKeys.map((side) => c.schedule(() => fetchPatterns(c, side))),
      );
      if (isStale(c) || !sel || !base) return;
      const row = buildPatternsRow(sel, base);
      if (!row) return;
      c.rows.set(PATTERNS_FIELD, row);
      publishRows(c);
    } catch {
      // Patterns are an optional dimension; a failure must not mask the field rows.
    }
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
    return describeRules({
      mode: pendingSlow ? "slow" : sides.mode,
      range: input.range,
      selection: input.selection,
      recentMid: recentSplit(input.range).mid,
      baseFilter: input.baseFilter,
      errorText: detectErrorRule(input.fields)?.text ?? null,
      slowField,
      slowThreshold,
      time: timeText(input),
      words: {
        everythingElse: gt("drillDown.rule.everythingElse"),
        notMatching: gt("drillDown.rule.notMatching"),
        faster90: gt("drillDown.rule.faster90"),
        restOfRange: gt("drillDown.rule.restOfRange"),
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
    if (!(await prepareSides(c)) || isStale(c)) return;
    const batches = chunk([...c.candidates.values()], BATCH_SIZE);
    await Promise.all(batches.map((batch) => scoreBatch(c, batch)));
    if (isStale(c)) return;
    c.scoringDone = true;
    const deferred = [...c.deferred];
    c.deferred.clear();
    const again = [...c.rescore];
    c.rescore.clear();
    const extra = Promise.all([scoreExtra(c, deferred), ...again.map((f) => rescoreNow(c, f))]);
    if (!c.comparing) return extra;
    const prev = lastFinished !== null && lastFinished.scope === scopeKey(c) ? lastFinished : null;
    if (prev?.patterns) {
      c.rows.set(PATTERNS_FIELD, prev.patterns);
      publishRows(c);
    }
    if (prev?.together) state.value.together = prev.together;
    await Promise.all([
      extra,
      prev?.together ? Promise.resolve() : runTogether(c),
      prev?.patterns ? Promise.resolve() : runPatterns(c),
    ]);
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
  });

  const candidateIdentity = (input: DrillDownAnalysisInput): string =>
    JSON.stringify(
      selectCandidateFields(input.fields, input.samples, [], candidateOptions(input)).map((f) => [
        f.name,
        f.kind,
        f.numericType,
      ]),
    );

  /** Scores fields outside the ranked set and appends them without reordering existing rows. */
  const scoreExtra = async (c: RunContext, names: string[]) => {
    const wanted = [...new Set(names)].filter(
      (n) => n !== "" && n !== PATTERNS_FIELD && !c.rows.has(n),
    );
    if (wanted.length === 0) return;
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
      chunk(fresh, BATCH_SIZE).map(async (batch) => {
        try {
          const rows = await scoreInto(c, batch);
          if (isStale(c)) return;
          const shown = new Set(state.value.rows.map((r) => r.field));
          state.value.rows = [...state.value.rows, ...rows.filter((r) => !shown.has(r.field))];
        } catch (err) {
          fail(c, err);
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
    try {
      const [row] = await scoreInto(c, [cand]);
      if (isStale(c) || !row) return;
      const shown = state.value.rows.some((r) => r.field === field);
      state.value.rows = shown
        ? state.value.rows.map((r) => (r.field === field ? row : r))
        : [...state.value.rows, row];
    } catch (err) {
      fail(c, err);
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
    if (!c.scoringDone) {
      fields.forEach((f) => c.deferred.add(f));
      return;
    }
    void scoreExtra(c, fields);
  };

  const newContext = (input: DrillDownAnalysisInput, base?: RunContext): RunContext => {
    controller?.abort();
    controller = new AbortController();
    const sides = base ? base.sides : buildSides(input);
    const comparing = sides.mode !== "none";
    const candidates = base
      ? base.candidates
      : new Map(
          selectCandidateFields(
            input.fields,
            input.samples,
            input.pinned,
            candidateOptions(input),
          ).map((c) => [c.name, c]),
        );
    return {
      gen: ++generation,
      input,
      sides,
      comparing,
      sideKeys: comparing ? ["selection", "baseline"] : ["selection"],
      signal: controller.signal,
      schedule: createLimiter(MAX_CONCURRENT),
      candidates,
      rows: base ? base.rows : new Map(),
      distinct: base ? base.distinct : new Map(),
      numeric: base ? base.numeric : new Map(),
      binsRequested: base ? base.binsRequested : new Set(),
      candidateKey: base ? base.candidateKey : candidateIdentity(input),
      scoringDone: base !== undefined,
      deferred: new Set(),
      rescore: new Set(),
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
    // Point the entry at the live maps so bins loaded from here on are cached too.
    writeCache(key, { ...entry, rows: c.rows, distinct: c.distinct, numeric: c.numeric });
    state.value = {
      ...state.value,
      ...entry.snapshot,
      histogramLoading: false,
      pendingFields: 0,
    };
    state.value.rule = ruleState(c.input, c.sides, entry.snapshot.slowThreshold).rule;
    publishRows(c);
    c.scoringDone = true;
    finish(c);
    void scoreExtra(c, c.input.pinned);
  };

  const run = (input: DrillDownAnalysisInput) => {
    const c = newContext(input);
    ctx = c;
    const key = cacheKey(c);
    const slowField = detectSlowField(input.fields);
    const rules = ruleState(input, c.sides, null);
    state.value = {
      sides: c.sides,
      // A pending slow threshold still ends in a comparison, so the UI should not flash browse mode.
      comparing: c.comparing || needsSlowThreshold(input),
      histogram: [],
      histogramInterval: null,
      histogramLoading: true,
      rows: [],
      pendingFields: c.candidates.size,
      together: null,
      selectionTotal: null,
      baselineTotal: null,
      errorsPresetAvailable: detectErrorRule(input.fields) !== null,
      slowPresetAvailable: slowField !== null,
      slowPresetField: slowField,
      slowThreshold: null,
      slowEmpty: false,
      rule: rules.rule,
      presetRules: rules.presetRules,
      runId,
      error: null,
    };
    const cached = readCache(key);
    if (cached) {
      restore(c, key, cached);
      return;
    }
    void Promise.all([runHistogram(c), runScoring(c)]).then(() => {
      if (isStale(c)) return;
      finish(c);
      if (state.value.error !== null) return;
      writeCache(key, {
        at: Date.now(),
        snapshot: {
          histogram: state.value.histogram,
          histogramInterval: state.value.histogramInterval,
          together: state.value.together,
          selectionTotal: state.value.selectionTotal,
          baselineTotal: state.value.baselineTotal,
          sides: c.sides,
          comparing: c.comparing,
          slowThreshold: state.value.slowThreshold ?? null,
          slowEmpty: state.value.slowEmpty ?? false,
        },
        rows: c.rows,
        distinct: c.distinct,
        numeric: c.numeric,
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
    state.value.pendingFields = 0;
    state.value.histogramLoading = false;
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

  const loadBins = (field: string) => {
    const c = ctx;
    if (!c) return;
    const row = c.rows.get(field);
    if (!row || row.kind !== "numeric" || c.binsRequested.has(field)) return;
    c.binsRequested.add(field);
    const stats = c.numeric.get(field);
    if (!stats) return;
    const bounds = [stats.selection, ...(stats.baseline ? [stats.baseline] : [])].map((s) => ({
      min: s.min,
      max: s.max,
      p99: s.p99,
    }));
    const spec = computeBinSpec(bounds);
    if (!spec) return;
    patchRow(c, field, { binsLoading: true });
    runSides(c, (side) => buildBinsSql(c.input.streamName, field, spec, c.sides, side))
      .then((results) => {
        if (isStale(c)) return;
        const bins = parseBins(
          spec,
          results[0] ?? [],
          results[1] ?? [],
          stats.selection.n,
          stats.baseline?.n ?? 0,
          c.candidates.get(field)?.integerType ?? false,
        );
        patchRow(c, field, { bins, binsLoading: false });
      })
      .catch((err: unknown) => {
        if (isStale(c)) return;
        c.binsRequested.delete(field);
        patchRow(c, field, { binsLoading: false });
        fail(c, err);
      });
  };

  if (getCurrentScope()) {
    onScopeDispose(() => {
      generation++;
      controller?.abort();
    });
  }

  return { state, run, cancel, loadBins, scoreFields, rescoreField };
}
