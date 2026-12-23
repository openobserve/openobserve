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

// useVersionCompare.ts — orchestrator composable for the "compare two agent
// versions" mode on LLM Insights. Wraps TWO independent useLLMInsights()
// scopes (armA/armB) so each arm's kpi/loading/error stay isolated (no
// shared-ref race), resolves the per-arm time windows via
// resolveCompareWindows, fires both fetchAll passes + both raw-sample pulls
// concurrently, then assembles a CompareResult via buildCompareResult.

import { ref, computed, shallowRef, type Ref } from "vue";
import { useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import useHttpStreaming from "@/composables/useStreamingSearch";
import { b64EncodeUnicode, generateTraceContext } from "@/utils/zincutils";
import {
  compareAgentVersions,
  type GenAiAgentListItem,
  type CompareAgentVersionsResponse,
  type ErrorDiff,
} from "@/services/gen-ai-agent-mapping.service";
import { useLLMInsights, type LLMKPI, type LLMSparklineSeries } from "./useLLMInsights";
import { cancelQueriesOnServer } from "./useLLMStreamQuery";
import {
  resolveCompareWindows,
  type AlignMode,
  type CompareWindows,
} from "../versionCompare/windows";
import {
  buildCompareResult,
  buildCompareResultFromEndpoint,
  endpointHasSufficientLatencyAndCost,
  type CompareResult,
} from "../versionCompare/compareResult";
import { fetchRawSample, type RawSampleQueryRunner } from "../versionCompare/rawSample";
import { buildAgentTraceFilter } from "../llmAgentFilter";
import { SAMPLE_CAP } from "../versionCompare/constants";

/** One version's side of a comparison. A failed one has no numbers and no series. */
interface ComparedArm {
  kpi: LLMKPI;
  sparklines: LLMSparklineSeries;
  error: string | null;
}

/** What one run compared, with the windows, series and notes that describe it: replaced as a whole. */
interface Comparison {
  /** What the run was asked for: versions, alignment and picked windows. */
  key: string;
  windows: CompareWindows | null;
  /** null when it failed. */
  result: CompareResult | null;
  a: ComparedArm;
  b: ComparedArm;
  errorDiff: ErrorDiff | null;
  note: string | null;
}

const UNSET_ERROR = "Cannot compare an UNSET (no version) slot";

function isUnset(agent: GenAiAgentListItem | null | undefined): boolean {
  return !agent || agent.version === null || agent.version === undefined;
}

function isSameVariant(
  a: GenAiAgentListItem | null | undefined,
  b: GenAiAgentListItem | null | undefined,
): boolean {
  if (!a || !b) return false;
  return (a.env ?? null) === (b.env ?? null) && (a.version ?? null) === (b.version ?? null);
}

/**
 * useVersionCompare — two-scope orchestrator for agent version comparison.
 *
 * @example
 *   const vc = useVersionCompare();
 *   vc.setPair(versionA, versionB);
 *   await vc.run("my_traces_stream");
 *   console.log(vc.result.value?.metrics);
 */
// Structural equality for the resolved compare WINDOW BOUNDS. Used to keep the
// `windows` ref referentially stable across an align switch that doesn't move
// the bounds (e.g. Manual↔Since-rollout on equal-lifetime versions), so the arm
// cards / chart header / overlay chart don't re-render and flicker. Deliberately
// ignores `mode` — the chart's overlay mode derives from the `align` ref, not
// from `windows.mode`, so a mode-only change must NOT force a windows reassign.
function windowsEqual(x: CompareWindows | null, y: CompareWindows | null): boolean {
  if (x === y) return true;
  if (!x || !y) return false;
  return (
    x.a.start === y.a.start &&
    x.a.end === y.a.end &&
    x.b.start === y.b.start &&
    x.b.end === y.b.end &&
    x.deltaMicros === y.deltaMicros &&
    x.limitedBy === y.limitedBy &&
    x.overlap === y.overlap
  );
}

export function useVersionCompare() {
  const store = useStore();
  const { t } = useI18nTyped();
  const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();

  const armA = useLLMInsights();
  const armB = useLLMInsights();

  // In-flight raw-sample queries by trace id; each settles its promise when cancelled.
  const rawSampleSettle = new Map<string, () => void>();
  // Bumped by every run() and cancel() (setPair cancels); a run that finds it changed writes nothing.
  let runToken = 0;
  // True until the run's result lands, its raw samples included.
  const running = ref(false);
  // The last comparison that ended by itself. It stays while the next one runs.
  const last = shallowRef<Comparison | null>(null);
  // What the newest run asks for, and whether Cancel ended it.
  const asked = shallowRef<Pick<Comparison, "key" | "windows"> | null>(null);
  const stopped = ref(false);

  const a = ref<GenAiAgentListItem | null>(null) as Ref<GenAiAgentListItem | null>;
  const b = ref<GenAiAgentListItem | null>(null) as Ref<GenAiAgentListItem | null>;
  const align = ref<AlignMode>("sinceRollout");
  // A first run has nothing to show yet, but its windows and alignment can be read and changed.
  const windows = computed(() => (last.value ?? asked.value)?.windows ?? null);
  // Cancel keeps a comparison only of what was asked for last.
  const cancelled = computed(
    () => stopped.value && (!last.value || last.value.key !== asked.value?.key),
  );

  const sameVariant = computed(() => isSameVariant(a.value, b.value));

  function setPair(variantA: GenAiAgentListItem, variantB: GenAiAgentListItem) {
    // The previous pair's queries must not run on or write into the new pair's arms.
    clear();
    a.value = variantA;
    b.value = variantB;
  }

  /** The same two versions as listed now, e.g. with a later `last_seen`; the result stays until the next run. */
  function updatePair(variantA: GenAiAgentListItem, variantB: GenAiAgentListItem) {
    a.value = variantA;
    b.value = variantB;
  }

  /**
   * Runner for `fetchRawSample`, mirroring `useLLMInsights.executeQuery`'s
   * transport conventions (base64-encode when configured, trace-id per
   * request) but collecting rows instead of driving incremental callbacks —
   * the bootstrap needs the whole sample at once.
   */
  function makeRunner(): RawSampleQueryRunner {
    return (sql: string, startMicros: number, endMicros: number) =>
      new Promise((resolve, reject) => {
        const traceId = generateTraceContext().traceId;
        const hits: any[] = [];
        rawSampleSettle.set(traceId, () => resolve(hits));
        const untrack = () => {
          rawSampleSettle.delete(traceId);
        };
        const useBase64 = store.state.zoConfig?.sql_base64_enabled;
        fetchQueryDataWithHttpStream(
          {
            queryReq: {
              query: {
                sql: useBase64 ? b64EncodeUnicode(sql) : sql,
                // The engine scans partitions by these bounds — they MUST be the
                // arm's real window (µs), not 0/0, or the search returns no rows
                // and every latency/cost metric falsely reads "insufficient".
                start_time: startMicros,
                end_time: endMicros,
                from: 0,
                size: SAMPLE_CAP,
              },
              ...(useBase64 ? { encoding: "base64" } : {}),
            },
            type: "search",
            pageType: "traces",
            searchType: "ui",
            traceId,
            org_id: store.state.selectedOrganization.identifier,
          },
          {
            data: (_payload: any, response: any) => {
              // Ignore non-hits frames (e.g. metadata repeating cached hits) to avoid duplicate samples.
              if (response?.type && response.type !== "search_response_hits") return;
              const rows: any[] = response.content?.results?.hits || [];
              if (rows.length > 0) hits.push(...rows);
            },
            error: (response: any) => {
              const message =
                response?.message ||
                response?.error ||
                response?.error_detail ||
                t("traces.failedToFetchRawSample");
              untrack();
              reject(new Error(message));
            },
            complete: () => {
              untrack();
              resolve(hits);
            },
            reset: () => {},
          },
        );
      });
  }

  /**
   * @param manualWindows optional caller-supplied windows for `align ===
   *   "manual"` (the manual-override escape hatch — spec §8). When provided,
   *   the given arm's resolved window is REPLACED with the caller's window
   *   (still passed through `resolveCompareWindows`'s manual branch for the
   *   other arm / overlap bookkeeping); only meaningful in manual align mode.
   */
  async function run(
    stream: string,
    manualWindows?: { a?: { start: number; end: number }; b?: { start: number; end: number } },
    sharedWindow?: { start: number; end: number; picked?: string },
  ): Promise<void> {
    const token = ++runToken;
    const live = () => token === runToken;
    if (!a.value || !b.value) return;

    if (isUnset(a.value) || isUnset(b.value)) {
      refuse(isUnset(a.value) && UNSET_ERROR, isUnset(b.value) && UNSET_ERROR);
      return;
    }

    if (sameVariant.value) {
      return;
    }

    const nowMicros = Date.now() * 1000;
    const va = a.value;
    const vb = b.value;
    if (
      va.first_seen == null ||
      va.last_seen == null ||
      vb.first_seen == null ||
      vb.last_seen == null
    ) {
      const unseen = "Missing first/last seen";
      refuse(
        (va.first_seen == null || va.last_seen == null) && unseen,
        (vb.first_seen == null || vb.last_seen == null) && unseen,
      );
      return;
    }

    const resolved = resolveCompareWindows(
      { firstSeen: va.first_seen, lastSeen: va.last_seen },
      { firstSeen: vb.first_seen, lastSeen: vb.last_seen },
      nowMicros,
      align.value,
    );
    // Manual override: replace one or both arm windows with the caller's
    // explicit start/end (the t0-skew escape hatch). Only meaningful in
    // manual mode, but applied unconditionally when supplied — the resolver's
    // manual branch already returns natural windows as the baseline.
    if (manualWindows?.a) resolved.a = manualWindows.a;
    if (manualWindows?.b) resolved.b = manualWindows.b;
    running.value = true;
    stopped.value = false;
    const versions = [va.env, va.version, vb.env, vb.version];
    asked.value = {
      key: JSON.stringify([versions, align.value, manualWindows, sharedWindow?.picked]),
      // Keep the same object reference when the resolved windows are unchanged, so
      // downstream consumers (arm cards, chart header, overlay-chart mode) don't
      // re-render on a no-op align switch — only a genuine window change (e.g.
      // toggling sameWallClock) reassigns and re-renders. Prevents the panel flicker.
      windows: windowsEqual(windows.value, resolved) ? windows.value : resolved,
    };

    // sameWallClock: both arms query the SAME page window (when supplied) so
    // the comparison is a true wall-clock overlay, not each arm's disjoint
    // natural lifetime. The resolver's `resolved` windows are still what
    // `windows` displays (VersionWindowCard etc.); only the actual
    // fetch/sample calls below are redirected to the shared window.
    const useShared = align.value === "sameWallClock" && !!sharedWindow;
    const queryA = useShared ? (sharedWindow as { start: number; end: number }) : resolved.a;
    const queryB = useShared ? (sharedWindow as { start: number; end: number }) : resolved.b;

    const runner = makeRunner();

    const errors: { errorA?: string; errorB?: string } = {};
    const fetchAPromise = armA
      .fetchAll(stream, queryA.start, queryA.end, va, "", false, { includeLatency: false })
      .catch((e: any) => {
        errors.errorA = e?.message || t("traces.failedToFetchVersionA");
      });
    const fetchBPromise = armB
      .fetchAll(stream, queryB.start, queryB.end, vb, "", false, { includeLatency: false })
      .catch((e: any) => {
        errors.errorB = e?.message || t("traces.failedToFetchVersionB");
      });

    // Default path: the sketch-merge compare endpoint for latency (p50/p95/
    // p99) + cost. Error-rate + volume are NOT in the endpoint response (C2
    // — no valid trace denominator in the rollup) and stay computed from the
    // KPI fetches above, unchanged.
    const orgId = store.state.selectedOrganization.identifier;
    const endpointPromise: Promise<CompareAgentVersionsResponse | null> = compareAgentVersions(
      orgId,
      {
        agent_name: va.name,
        // "" = the env-less variant; null would mean any env.
        env: va.env ?? "",
        version: va.version ?? null,
        start_time: queryA.start,
        end_time: queryA.end,
      },
      {
        agent_name: vb.name,
        env: vb.env ?? "",
        version: vb.version ?? null,
        start_time: queryB.start,
        end_time: queryB.end,
      },
    )
      .then((res: any) => res.data as CompareAgentVersionsResponse)
      .catch(() => null);

    const [snapshotA, snapshotB, endpointResponse] = await Promise.all([
      fetchAPromise,
      fetchBPromise,
      endpointPromise,
    ]);
    // A superseded or cancelled run writes nothing.
    if (!live()) return;
    // An arm's KPI fetch failed: the previous result belongs to another window, so clear it.
    if (!snapshotA || !snapshotB) {
      settle(null, errors);
      return;
    }

    const useEndpoint = !!endpointResponse && endpointHasSufficientLatencyAndCost(endpointResponse);

    if (useEndpoint && endpointResponse) {
      // No raw scan on this path — nothing to disclose as sample-capped.
      settle(
        buildCompareResultFromEndpoint(armA.kpi.value, armB.kpi.value, endpointResponse, resolved),
        { errorDiff: endpointResponse.error_diff },
      );
      return;
    }

    // Fallback: the endpoint reported `insufficient` (or errored/threw) for
    // latency/cost — fall back to the raw-sample bootstrap path so nothing
    // regresses on sketch-absent windows.
    const filterA = buildAgentTraceFilter(va, stream);
    const filterB = buildAgentTraceFilter(vb, stream);

    const sampleAPromise = fetchRawSample(stream, filterA, queryA.start, queryA.end, runner).catch(
      (e: any) => {
        errors.errorA = e?.message || t("traces.failedToFetchSampleA");
        return { durations: [], costs: [] };
      },
    );
    const sampleBPromise = fetchRawSample(stream, filterB, queryB.start, queryB.end, runner).catch(
      (e: any) => {
        errors.errorB = e?.message || t("traces.failedToFetchSampleB");
        return { durations: [], costs: [] };
      },
    );

    const [samplesA, samplesB] = await Promise.all([sampleAPromise, sampleBPromise]);
    if (!live()) return;

    // Raw-sample fallback path has no error diff (only the sketch-merge
    // endpoint computes it).
    // Sample-cap disclosure: latency/cost intervals only ever see up to
    // SAMPLE_CAP randomly-sampled traces per arm, regardless of traceCount —
    // surface that so the numbers aren't mistaken for exhaustive.
    settle(buildCompareResult(armA.kpi.value, armB.kpi.value, samplesA, samplesB, resolved, 1), {
      ...errors,
      note: t("aiObservability.versionCompare.sampledNote", { cap: SAMPLE_CAP }),
    });
  }

  const armOf = (arm: typeof armA, error?: string | false): ComparedArm => ({
    kpi: arm.kpi.value,
    sparklines: arm.sparklines.value,
    error: error || arm.error.value,
  });

  /** Ends the run: its result and all that describes the result change together. */
  function settle(
    result: CompareResult | null,
    about: {
      errorDiff?: ErrorDiff | null;
      note?: string;
      errorA?: string | false;
      errorB?: string | false;
    } = {},
  ) {
    last.value = {
      ...(asked.value ?? { key: "", windows: null }),
      result,
      a: armOf(armA, about.errorA),
      b: armOf(armB, about.errorB),
      errorDiff: about.errorDiff ?? null,
      note: about.note ?? null,
    };
    running.value = false;
  }

  /** A run that cannot start: the one it replaces may no longer land, and nothing compared is left. */
  function refuse(errorA: string | false, errorB: string | false) {
    clear();
    settle(null, { errorA, errorB });
  }

  /**
   * Both arms plus any in-flight raw-sample fetch outlive the component otherwise; the consumer must call this on unmount.
   * `isAwaited`: a run was about to start.
   */
  function cancel(isAwaited = false) {
    runToken++;
    const settles = [...rawSampleSettle];
    rawSampleSettle.clear();
    settles.forEach(([traceId, settle]) => {
      cancelStreamQueryBasedOnRequestId({
        trace_id: traceId,
        org_id: store.state.selectedOrganization?.identifier,
      });
      // The transport drops its callbacks on cancel, so settle here; run() sees it is stale.
      settle();
    });
    cancelQueriesOnServer(
      store.state.selectedOrganization?.identifier,
      settles.map(([traceId]) => traceId),
    );
    armA.cancelAll();
    armB.cancelAll();
    if (running.value || isAwaited) stopped.value = true;
    running.value = false;
  }

  /** Cancels and forgets the last comparison. */
  function clear() {
    cancel();
    armA.clear();
    armB.clear();
    last.value = null;
    asked.value = null;
    stopped.value = false;
  }

  return {
    setPair,
    updatePair,
    align,
    run,
    cancel,
    clear,
    kpiA: computed(() => last.value?.a.kpi ?? null),
    kpiB: computed(() => last.value?.b.kpi ?? null),
    // Consumers (VersionOverlayChart wiring) rebase the per-arm bucket series onto
    // elapsed-hours/wall-clock without a second fetch; null until a run ends.
    sparklinesA: computed(() => last.value?.a.sparklines ?? null),
    sparklinesB: computed(() => last.value?.b.sparklines ?? null),
    loading: running,
    /** The last run was cancelled, and the result left is of other versions, alignment or windows. */
    cancelled,
    errorA: computed(() => last.value?.a.error ?? null),
    errorB: computed(() => last.value?.b.error ?? null),
    windows,
    result: computed(() => last.value?.result ?? null),
    sampledNote: computed(() => last.value?.note ?? null),
    errorDiff: computed(() => last.value?.errorDiff ?? null),
    sameVariant,
  };
}
