//  Copyright 2026 OpenObserve Inc.

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.

// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { getCurrentInstance, ref, shallowReactive } from "vue";
import { useStore, type Store } from "vuex";
import { isEqual } from "lodash-es";
import config from "@/aws-exports";
import { gt, type I18nKey, type I18nText } from "@/types/i18n";
import { searchState, type SearchObject } from "@/composables/useLogs/searchState";
import {
  REASON_KIND,
  buildLogsSignature,
  createAutoRun,
  panelConfigSignature,
  sameSignature,
  type AutoRunConfig,
  type AutoRunEngine,
  type AutoRunMeta,
  type AutoRunStore,
  type LogsSignature,
  type PersistAction,
  type PersistSurface,
  type RequestRunOptions,
  type RequestRunResult,
  type RunContext,
  type RunExecutors,
  type RunReason,
  type SearchMode,
} from "@/composables/useLogs/useAutoRun";
import {
  chooseNarrowPreset,
  estimateScanMb,
  isValidWindow,
  relativeWindow,
  type EstimateContext,
  type ScanEstimate,
  type WindowUs,
} from "@/utils/logs/estimateScanMb";
import { sqlSources } from "@/utils/logs/sqlSources";
import { inheritedRetentionDays } from "@/utils/dataRetention";
import { featureState, type FeatureStates } from "@/utils/featureGate";
import { freeTextGateFlags } from "@/utils/logs/freeTextScan";
import { notePageCancelled } from "@/composables/useLogs/logsRowNav";
import { noteUserScopeChange } from "@/composables/useLogs/useLogPermalink";
import type { RunError } from "@/utils/queryHistory/recentSearches";

export interface TransportPayload {
  traceId: string;
  type: string;
  isPagination?: boolean;
  queryReq?: unknown;
  generationId?: number;
}

/** A Logs grid search that finished or failed, for the recent-searches recorder. */
export interface LogsRunSettled {
  reasons: RunReason[];
  signature: LogsSignature;
  startUs: number;
  endUs: number;
  partial: boolean;
  noResults: boolean;
  /** Null when the search finished. */
  error: RunError | null;
}

export interface PanelConfigReader {
  /** With drawn, the config the chart was last handed rather than the editor's. */
  (surface: "visualize" | "build", drawn?: boolean): unknown;
}

export interface AutoRunTransport {
  abortTrace: (traceId: string, orgId: string) => void;
  serverCancel?: (orgId: string, traceIds: string[]) => Promise<unknown>;
}

const MODES: Record<string, SearchMode> = {
  logs: "logs",
  drilldown: "drilldown",
  patterns: "patterns",
  visualize: "visualize",
  build: "build",
};

const SCOPE_CHANGE_REASONS = new Set<RunReason>([
  "stream",
  "filter",
  "function",
  "zoom",
  "compare",
]);

const ROLE_BY_TYPE: Record<string, "hits" | "histogram" | "pageCount" | "other"> = {
  search: "hits",
  histogram: "histogram",
  pageCount: "pageCount",
};

let instance: ReturnType<typeof createLogsAutoRun> | null = null;
let appStore: Store<any> | null = null;
let transport: AutoRunTransport | null = null;
let logsSearchObj: SearchObject | null = null;

function noopExecutor(): void {
  return undefined;
}

function storeProxy(searchObj: () => SearchObject): AutoRunStore {
  const meta = new Proxy({} as AutoRunStore["meta"], {
    get: (_t, key) => (searchObj().meta as Record<PropertyKey, unknown>)[key],
    set: (_t, key, value) => {
      (searchObj().meta as Record<PropertyKey, unknown>)[key] = value;
      return true;
    },
  });
  const grid = () =>
    searchObj().data?.resultGrid as unknown as Record<PropertyKey, unknown> | undefined;
  const resultGrid = new Proxy({} as AutoRunStore["data"]["resultGrid"], {
    get: (_t, key) => grid()?.[key],
    set: (_t, key, value) => {
      const target = grid();
      if (target) target[key] = value;
      return true;
    },
  });
  return { meta, data: { resultGrid } };
}

export function zoConfig(): AutoRunConfig & Record<string, unknown> {
  return (appStore?.state as { zoConfig?: Record<string, unknown> } | undefined)?.zoConfig ?? {};
}

export function isSuperCluster(): boolean {
  return (
    config.isEnterprise === "true" &&
    !!zoConfig().super_cluster_enabled &&
    featureState(zoConfig().features as FeatureStates | undefined, "super_cluster") !== "locked"
  );
}

export function setAutoRunTransport(next: AutoRunTransport): void {
  transport = next;
}

function searchModeOf(toggle: string | undefined): SearchMode {
  return MODES[toggle ?? "logs"] ?? "logs";
}

function requestWindow(queryReq: unknown): WindowUs | null {
  const query = (queryReq as { query?: { start_time?: unknown; end_time?: unknown } } | null)
    ?.query;
  const startUs = Number(query?.start_time);
  const endUs = Number(query?.end_time);
  return Number.isFinite(startUs) && Number.isFinite(endUs) && endUs > 0
    ? { startUs, endUs }
    : null;
}

function toList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (value && typeof value === "object") return Object.values(value).map(String);
  return [];
}

export function readLogsSignature(searchObj: SearchObject): LogsSignature {
  const meta = searchObj.meta ?? {};
  const data = searchObj.data;
  const datetime = data.datetime ?? {};
  const scan = meta.freeTextScan ?? {};
  const superCluster = isSuperCluster();
  return buildLogsSignature({
    query: String(data.query ?? "").trim(),
    sqlMode: !!meta.sqlMode,
    streams: toList(data.stream?.selectedStream),
    streamType: data.stream?.streamType || "logs",
    time:
      datetime.type === "absolute"
        ? {
            type: "absolute",
            startUs: Number(datetime.startTime),
            endUs: Number(datetime.endTime),
          }
        : { type: "relative", period: String(datetime.relativeTimePeriod ?? "") },
    transformContent: data.tempFunctionContent ?? "",
    showTransformEditor: !!meta.showTransformEditor,
    quickMode: !!meta.quickMode,
    quickModeFields: meta.sqlMode ? [] : toList(data.stream?.interestingFieldList),
    regions: superCluster ? toList(meta.regions) : [],
    clusters: superCluster ? toList(meta.clusters) : [],
    refreshInterval: Number(meta.refreshInterval ?? 0),
    sortOrder: "desc",
    definedSchemas: String(meta.useUserDefinedSchemas ?? ""),
    freeTextScan: Object.keys(scan).length ? scan : undefined,
  });
}

export function scopeStreams(signature: LogsSignature): { names: string[]; resolved: boolean } {
  if (!signature.sqlMode) return { names: signature.streams, resolved: true };
  const parsed = sqlSources(signature.query);
  return { names: parsed.sources, resolved: parsed.resolved };
}

function signatureWindow(signature: LogsSignature, nowUs: number): WindowUs | null {
  if (signature.time.type === "absolute") {
    return { startUs: signature.time.startUs, endUs: signature.time.endUs };
  }
  return relativeWindow(signature.time.period, nowUs);
}

function estimateContext(nowUs: number, streamType: string): EstimateContext {
  return {
    nowUs,
    defaultRetentionDays: inheritedRetentionDays(appStore?.state ?? {}, streamType),
    superCluster: isSuperCluster(),
  };
}

export function estimateSignature(
  signature: LogsSignature,
  list: { name: string }[],
  nowUs: number,
): ScanEstimate {
  const { names } = scopeStreams(signature);
  return estimateScanMb(
    names,
    list,
    signatureWindow(signature, nowUs),
    estimateContext(nowUs, signature.streamType),
  );
}

function createLogsAutoRun() {
  const searchObj = () => logsSearchObj as SearchObject;
  const executors: RunExecutors = {
    logs: noopExecutor,
    patterns: noopExecutor,
    histogram: noopExecutor,
    visualize: noopExecutor,
  };
  let rearm: (() => void) | null = null;
  let panelConfigReader: PanelConfigReader | null = null;
  let skipClearResults = false;
  const searchAroundShown = ref(false);

  const traceGeneration = new Map<string, number>();
  let freeTextScanEpoch = 0;
  const generationEpoch = new Map<number, number>();
  const pendingLaunches = new Map<number, number>();
  const hitsDone = new Set<number>();
  const runReasons = new Map<number, RunReason[]>();
  const runSettledListeners = new Set<(run: LogsRunSettled) => void>();

  const nowUs = () => Date.now() * 1000;
  const streamList = () => (searchObj().data.streamResults?.list ?? []) as { name: string }[];

  const engine: AutoRunEngine = createAutoRun({
    getConfig: () => zoConfig(),
    store: storeProxy(searchObj),
    readSignature: () => readLogsSignature(searchObj()),
    getMode: () => searchModeOf(searchObj().meta.logsVisualizeToggle),
    getOrgId: () => searchObj().organizationIdentifier || "",
    estimate: (signature) => estimateSignature(signature, streamList(), nowUs()),
    executors: {
      logs: (ctx) => {
        if (ctx.op === "full") {
          leaveSearchAround();
          runReasons.clear();
          runReasons.set(ctx.generation.id, [...ctx.reasons]);
        }
        return executors.logs(ctx);
      },
      patterns: (ctx) => executors.patterns(ctx),
      histogram: (ctx) => executors.histogram(ctx),
      visualize: (ctx) => executors.visualize(ctx),
    },
    abortTrace: (traceId) => {
      transport?.abortTrace(traceId, searchObj().organizationIdentifier);
      notePageCancelled(searchObj(), traceId);
      const data = searchObj().data;
      data.searchRequestTraceIds = (data.searchRequestTraceIds ?? []).filter(
        (id: string) => id !== traceId,
      );
      traceGeneration.delete(traceId);
    },
    serverCancel:
      config.isEnterprise === "true"
        ? (orgId, traceIds) =>
            transport?.serverCancel?.(orgId, traceIds) ?? Promise.resolve(undefined)
        : undefined,
    pickNarrowPreset: (signature) => {
      const now = nowUs();
      const window = signatureWindow(signature, now);
      if (!isValidWindow(window)) return null;
      return chooseNarrowPreset(
        scopeStreams(signature).names,
        streamList(),
        estimateContext(now, signature.streamType),
        Number(zoConfig().auto_query_max_scan_mb ?? 0),
        window.endUs - window.startUs,
      );
    },
    getRefreshInterval: () => Number(searchObj().meta.refreshInterval ?? 0),
    resetLoading: () => {
      const obj = searchObj();
      obj.loading = false;
      obj.loadingHistogram = false;
      obj.loadingProgressPercentage = 0;
      obj.loadingHistogramProgressPercentage = 0;
    },
    resetHistogramLoading: () => {
      const obj = searchObj();
      obj.loadingHistogram = false;
      obj.loadingHistogramProgressPercentage = 0;
    },
    clearResults: () => {
      if (skipClearResults) return;
      const data = searchObj().data;
      data.queryResults = { hits: [] };
      data.histogram = {
        ...data.histogram,
        xData: [],
        yData: [],
        breakdownSeries: null,
      };
    },
    rearmRefresh: () => rearm?.(),
    onResetScope: () => clearPanelScopes(),
    getFreeTextFlags: () => freeTextGateFlags(searchObj(), (key) => gt(key as I18nKey)),
    readPanelConfigSignature: (surface) => {
      if (!panelConfigReader) return null;
      return panelConfigSignature(panelConfigReader(surface), readLogsSignature(searchObj()));
    },
    t: (key) => gt(key as I18nKey),
    log: (message, error) => console.warn(message, error),
  });

  function generationOf(payload: TransportPayload): number | null {
    return traceGeneration.get(payload.traceId) ?? payload.generationId ?? null;
  }

  function hasOpenTrace(generationId: number): boolean {
    for (const id of traceGeneration.values()) if (id === generationId) return true;
    return false;
  }

  function maybeSettle(generationId: number): void {
    if (!hitsDone.has(generationId)) return;
    if (hasOpenTrace(generationId) || (pendingLaunches.get(generationId) ?? 0) > 0) return;
    hitsDone.delete(generationId);
    pendingLaunches.delete(generationId);
    generationEpoch.delete(generationId);
    engine.settleGeneration(generationId);
  }

  function leaveSearchAround(): void {
    engine.clearSearchAroundInvalidation();
    searchAroundShown.value = false;
    const around = searchObj().data.searchAround;
    if (!around) return;
    around.indexTimestamp = -1;
    if (around.histogramHide) {
      searchObj().meta.showHistogram = true;
      around.histogramHide = false;
    }
  }

  function bindPayload(payload: TransportPayload): boolean {
    const generationId = payload.generationId;
    if (generationId === null || generationId === undefined) {
      if (payload.type === "search") leaveSearchAround();
      return true;
    }
    const role = ROLE_BY_TYPE[payload.type] ?? "other";
    if (!engine.registerTrace(generationId, payload.traceId, role)) return false;
    if (payload.type === "search") leaveSearchAround();
    traceGeneration.set(payload.traceId, generationId);
    if (!generationEpoch.has(generationId)) generationEpoch.set(generationId, freeTextScanEpoch);
    if (payload.type === "search") {
      engine.recordDispatch(generationId, {
        req: payload.queryReq,
        traceId: payload.traceId,
        pagination: !!payload.isPagination,
      });
    }
    return true;
  }

  function isPayloadCurrent(payload: TransportPayload): boolean {
    const generationId = generationOf(payload);
    if (generationId === null || generationId === undefined) return true;
    const epoch = generationEpoch.get(generationId) ?? freeTextScanEpoch;
    return epoch === freeTextScanEpoch && engine.isCurrent(generationId);
  }

  function stopFreeTextScan(stream: string): void {
    freeTextScanEpoch += 1;
    engine.cancelGeneration(null, { cause: "user" });
    const obj = searchObj();
    const scan = { ...(obj.meta.freeTextScan ?? {}) };
    delete scan[stream];
    obj.meta.freeTextScan = scan;
    invalidateExecuted("scan-stop");
    if ((obj.data.stream?.selectedStream?.length ?? 0) > 1) {
      engine.requestRun("explicit", { origin: "scan-stop" });
    }
  }

  function onPayloadData(payload: TransportPayload, responseType: string | undefined): void {
    const generationId = generationOf(payload);
    if (generationId === null || generationId === undefined || payload.type !== "search") return;
    if (responseType === "search_response_hits" || responseType === "search_response_metadata") {
      engine.recordChunk(generationId);
    }
  }

  function onPayloadComplete(payload: TransportPayload): void {
    const generationId = generationOf(payload);
    if (generationId === null || generationId === undefined) return;
    if (payload.type !== "search") return;
    emitRunSettled(payload, generationId, null);
    engine.recordComplete(generationId, payload.traceId);
  }

  function onPayloadError(payload: TransportPayload, error: RunError | null = null): void {
    const generationId = generationOf(payload);
    if (generationId === null || generationId === undefined) return;
    if (payload.type === "search") {
      emitRunSettled(payload, generationId, error ?? {});
      engine.recordFailure(generationId, payload.traceId);
    }
    finishPayload(payload);
  }

  // Only the first page of a full grid search counts; paging and histogram requests never do.
  function emitRunSettled(
    payload: TransportPayload,
    generationId: number,
    error: RunError | null,
  ): void {
    const reasons = runReasons.get(generationId);
    runReasons.delete(generationId);
    if (payload.isPagination || !reasons || !runSettledListeners.size) return;
    const gen = engine.currentGeneration("grid");
    if (!gen || gen.id !== generationId || gen.surface !== "logs") return;
    const window = requestWindow(payload.queryReq) ?? signatureWindow(gen.signature, nowUs());
    if (!window) return;
    const { query } = (payload.queryReq ?? {}) as { query?: { query_fn?: string } };
    const run: LogsRunSettled = {
      reasons,
      signature: gen.signature,
      startUs: window.startUs,
      endUs: window.endUs,
      partial: error === null && searchObj().data.queryResults?.is_partial === true,
      // A VRL may have dropped the whole first page while later pages still have rows.
      noResults: error === null && !query?.query_fn && hasNoHits(searchObj().data.queryResults),
      error,
    };
    runSettledListeners.forEach((listener) => {
      try {
        listener(run);
      } catch (err) {
        console.warn("autoRun: run-settled listener failed", err);
      }
    });
  }

  function onRunSettled(listener: (run: LogsRunSettled) => void): () => void {
    runSettledListeners.add(listener);
    return () => runSettledListeners.delete(listener);
  }

  function finishPayload(payload: TransportPayload): void {
    const generationId = generationOf(payload);
    traceGeneration.delete(payload.traceId);
    if (generationId === null || generationId === undefined) return;
    if (payload.type === "search") hitsDone.add(generationId);
    maybeSettle(generationId);
  }

  function trackLaunch(generationId: number | null | undefined, launch: unknown): void {
    if (generationId === null || generationId === undefined) return;
    pendingLaunches.set(generationId, (pendingLaunches.get(generationId) ?? 0) + 1);
    Promise.resolve(launch)
      .catch(() => undefined)
      .then(() => new Promise((resolve) => setTimeout(resolve, 0)))
      .then(() => {
        pendingLaunches.set(
          generationId,
          Math.max(0, (pendingLaunches.get(generationId) ?? 1) - 1),
        );
        maybeSettle(generationId);
      });
  }

  function finishDispatch(generationId: number, opts: { hitsDone?: boolean } = {}): void {
    if (opts.hitsDone || !hasOpenTrace(generationId)) hitsDone.add(generationId);
    maybeSettle(generationId);
  }

  function adoptHandOver(ctx: RunContext): void {
    ctx.generation.traces.forEach((trace) => {
      if (traceGeneration.has(trace.traceId)) traceGeneration.set(trace.traceId, ctx.generation.id);
    });
  }

  function invalidateExecuted(reason: string): void {
    skipClearResults = reason === "search-around";
    searchAroundShown.value = reason === "search-around";
    try {
      engine.invalidateExecuted(reason);
    } finally {
      skipClearResults = false;
    }
  }

  function recordWindowMove(
    generationId: number | null | undefined,
    bounds: { startUs: number; endUs: number },
  ): void {
    const id = generationId ?? engine.currentGeneration("grid")?.id;
    if (id === null || id === undefined) return;
    engine.recordWindowMove(id, bounds);
  }

  function isUnchangedRefinement(reason: RunReason): boolean {
    if (REASON_KIND[reason] !== "refinement") return false;
    const obj = searchObj();
    if (obj.meta.autoRunBlocked) return false;
    const target = obj.meta.pendingExecution ?? obj.meta.executed;
    return !!target && sameSignature(readLogsSignature(obj), target.signature);
  }

  function request(
    reason: RunReason,
    options: RequestRunOptions = {},
  ): RequestRunResult | "unchanged" {
    if (SCOPE_CHANGE_REASONS.has(reason)) noteUserScopeChange();
    const stream = searchObj().data.stream;
    if (
      REASON_KIND[reason] !== "explicit" &&
      (!stream?.streamLists?.length || !stream?.selectedStream?.length)
    ) {
      return "skipped-ineligible";
    }
    if (isUnchangedRefinement(reason) && !engine.hasPendingRequest()) return "unchanged";
    return engine.requestRun(reason, options);
  }

  function persistReason(
    surface: PersistSurface,
    action?: PersistAction,
    options: { allowNotRun?: boolean } = {},
  ): I18nText | null {
    if (surface === "logs" && searchAroundShown.value)
      return gt("search.autoRunSearchAroundActive");
    const decision = engine.canPersistOrShare(surface, action, options);
    return decision.ok ? null : decision.reason;
  }

  type PanelScope = { surface: "visualize" | "build"; signature: LogsSignature };
  let panelRun: {
    generationId: number;
    started: boolean;
    failed: boolean;
    dispatched: string | null;
    scope: PanelScope | null;
  } | null = null;
  let outsideRunLoad: PanelScope | null = null;

  function currentPanelSignature(): string | null {
    if (!panelConfigReader) return null;
    const surface =
      searchModeOf(searchObj().meta.logsVisualizeToggle) === "build" ? "build" : "visualize";
    return panelConfigSignature(panelConfigReader(surface), readLogsSignature(searchObj()));
  }

  // Charts also reload outside an engine run (tab switch, config re-render), so the scope is noted on every load.
  const panelScopes = shallowReactive<Partial<Record<"visualize" | "build", LogsSignature>>>({});
  // A chart fetches with the window and query it was last handed, never the picker's live ones.
  const appliedScopes: Partial<Record<"visualize" | "build", LogsSignature>> = {};

  function panelSurface(): "visualize" | "build" | null {
    const mode = searchModeOf(searchObj().meta.logsVisualizeToggle);
    return mode === "visualize" || mode === "build" ? mode : null;
  }

  function isPanelScopeStale(): boolean {
    const surface = panelSurface();
    const loaded = surface ? panelScopes[surface] : undefined;
    if (!surface || !loaded) return false;
    return !samePanelScope(surface, readLogsSignature(searchObj()), loaded);
  }

  function samePanelScope(
    surface: "visualize" | "build",
    live: LogsSignature,
    loaded: LogsSignature,
  ): boolean {
    if (surface !== "build") return sameSignature(live, loaded);
    // Build's chart runs its own generated SQL, so only the search bar's wording and SQL mode differ there.
    const { query, sqlMode, quickMode, quickModeFields } = loaded;
    return sameSignature({ ...live, query, sqlMode, quickMode, quickModeFields }, loaded);
  }

  function currentPanelScope(): PanelScope | null {
    const surface = panelSurface();
    return surface ? { surface, signature: readLogsSignature(searchObj()) } : null;
  }

  function notePanelScopeApplied(): PanelScope | null {
    const scope = currentPanelScope();
    if (scope) appliedScopes[scope.surface] = scope.signature;
    return scope;
  }

  function appliedPanelScope(): PanelScope | null {
    const surface = panelSurface();
    const signature = surface ? appliedScopes[surface] : undefined;
    return surface && signature ? { surface, signature } : null;
  }

  // A cancelled or failed load never showed the new scope, so only a load that ends cleanly counts.
  function commitPanelScope(scope: PanelScope | null): void {
    if (scope) panelScopes[scope.surface] = scope.signature;
  }

  function clearPanelScopes(): void {
    delete panelScopes.visualize;
    delete panelScopes.build;
    delete appliedScopes.visualize;
    delete appliedScopes.build;
    outsideRunLoad = null;
  }

  // Logs results reused by Visualize carry the time window they ran with, not the picker's.
  function executedTimeMatches(): boolean {
    const executed = searchObj().meta.executed as AutoRunMeta["executed"];
    // A Search run in flight has cleared the record but may already show its new window's rows.
    return !!executed && isEqual(executed.signature.time, readLogsSignature(searchObj()).time);
  }

  function beginPanelRun(generationId: number, abort?: () => void): void {
    engine.recordPanelDispatch(generationId);
    if (abort) engine.registerAbort(generationId, abort);
    panelRun = { generationId, started: false, failed: false, dispatched: null, scope: null };
  }

  function markPanelDispatched(generationId: number): void {
    if (panelRun?.generationId !== generationId || panelRun.dispatched !== null) return;
    panelRun.scope = notePanelScopeApplied();
    panelRun.dispatched = currentPanelSignature();
  }

  function openPanelRun(abort?: () => void): number {
    const generation = engine.newGeneration({
      lane: "grid",
      kind: "explicit",
      reason: "run",
      op: "visualize",
      signature: readLogsSignature(searchObj()),
    });
    beginPanelRun(generation.id, abort);
    return generation.id;
  }

  function noteReusedPanelResult(): void {
    if (panelSurface() !== "visualize") return;
    const signature = currentPanelSignature();
    if (signature !== null) engine.recordReusedPanel(signature);
  }

  function markPanelFailed(): void {
    if (panelRun) panelRun.failed = true;
  }

  function endPanelRun(ok: boolean): void {
    const run = panelRun;
    panelRun = null;
    if (!run) return;
    const signature = run.dispatched;
    if (ok && signature) {
      if (engine.recordPanelComplete(run.generationId, signature)) commitPanelScope(run.scope);
    } else engine.recordPanelFailure(run.generationId);
    engine.settleGeneration(run.generationId);
  }

  // Only a redraw of the run's own scope, still shown in the search bar, may stand in for a run of what it drew.
  function recordPanelRedraw(scope: PanelScope | null): void {
    if (!scope || !panelConfigReader || scope.surface !== panelSurface()) return;
    const live = readLogsSignature(searchObj());
    if (!samePanelScope(scope.surface, live, scope.signature)) return;
    const drawn = panelConfigSignature(panelConfigReader(scope.surface, true), live);
    engine.recordPanelRedraw(scope.surface, drawn, (ran) =>
      samePanelScope(scope.surface, ran, scope.signature),
    );
  }

  function panelLoadingChanged(loading: boolean, hasErrors: boolean): void {
    if (!panelRun) {
      if (loading) outsideRunLoad = appliedPanelScope();
      else if (!hasErrors) {
        commitPanelScope(outsideRunLoad);
        recordPanelRedraw(outsideRunLoad);
      }
      if (!loading) outsideRunLoad = null;
      return;
    }
    if (loading) {
      panelRun.started = true;
      markPanelDispatched(panelRun.generationId);
      return;
    }
    if (!panelRun.started) return;
    endPanelRun(!panelRun.failed && !hasErrors);
  }

  // A hidden chart parks its load until shown, so an unstarted run would hold the engine busy.
  function cancelUnstartedPanelRun(): void {
    const run = panelRun;
    if (!run || run.started) return;
    panelRun = null;
    engine.recordPanelFailure(run.generationId, true);
    engine.settleGeneration(run.generationId);
  }

  // A load that ends without querying never flips loading, so the run it was handed would stay open.
  function panelLoadEndedWithoutFetch(shown: boolean): void {
    const run = panelRun;
    if (!run || run.started || run.dispatched === null) return;
    if (shown) endPanelRun(!run.failed);
    else cancelUnstartedPanelRun();
  }

  function cancelPanelLoad(): void {
    outsideRunLoad = null;
    if (panelRun) panelRun.scope = null;
  }

  function hasPanelRun(generationId: number): boolean {
    return panelRun?.generationId === generationId;
  }

  // A chart load outside a panel run never reports an executed run, so the URL keeps the last shown query.
  function openToggleChartRun(reusesLogsResults: boolean, abort?: () => void): number | null {
    if (reusesLogsResults || searchObj().meta.logsVisualizeToggle !== "visualize") return null;
    const live = engine.currentGeneration("grid");
    if (live && !live.cancelled && !live.settled && hasPanelRun(live.id)) return null;
    return openPanelRun(abort);
  }

  function searchAroundActive(): boolean {
    return searchAroundShown.value;
  }

  return {
    engine,
    executors,
    setExecutors: (next: Partial<RunExecutors>) => Object.assign(executors, next),
    setRearmRefresh: (fn: (() => void) | null) => {
      rearm = fn;
    },
    setPanelConfigReader: (fn: PanelConfigReader | null) => {
      panelConfigReader = fn;
    },
    readSignature: () => readLogsSignature(searchObj()),
    request,
    bindPayload,
    isPayloadCurrent,
    onPayloadData,
    onPayloadComplete,
    onPayloadError,
    onRunSettled,
    finishPayload,
    trackLaunch,
    finishDispatch,
    adoptHandOver,
    invalidateExecuted,
    stopFreeTextScan,
    recordWindowMove,
    persistReason,
    searchAroundActive,
    beginPanelRun,
    markPanelDispatched,
    openPanelRun,
    markPanelFailed,
    endPanelRun,
    cancelUnstartedPanelRun,
    panelLoadEndedWithoutFetch,
    panelLoadingChanged,
    cancelPanelLoad,
    notePanelScopeApplied,
    isPanelScopeStale,
    executedTimeMatches,
    hasPanelRun,
    openToggleChartRun,
    noteReusedPanelResult,
    panelSignature: (surface: "visualize" | "build") =>
      panelConfigReader
        ? panelConfigSignature(panelConfigReader(surface), readLogsSignature(searchObj()))
        : null,
  };
}

// A run that settled without writing any rows, as opposed to one whose result is still unknown.
const hasNoHits = (results: { hits?: unknown; total?: unknown } | undefined): boolean =>
  Array.isArray(results?.hits) && results.hits.length === 0 && !(Number(results?.total) > 0);

export type LogsAutoRun = ReturnType<typeof createLogsAutoRun>;

export function useLogsAutoRun(): LogsAutoRun {
  if (getCurrentInstance()) {
    appStore = appStore ?? useStore() ?? null;
    logsSearchObj = searchState().searchObj as SearchObject;
  }
  logsSearchObj = logsSearchObj ?? (searchState().searchObj as SearchObject);
  instance = instance ?? createLogsAutoRun();
  return instance;
}

export function resetLogsAutoRunForTests(store: Store<any> | null = null): void {
  instance = null;
  appStore = store;
  transport = null;
  logsSearchObj = null;
}
