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

import { ref, computed, getCurrentScope, onScopeDispose, Ref } from "vue";
import type { TranslateFn } from "@/types/i18n";
import { useStore } from "vuex";
import { streamSqlQuery } from "@/composables/useStreamingSql";
import useStreams from "@/composables/useStreams";
import useCorrelatedTracesStream from "@/composables/rum/useCorrelatedTracesStream";
import { traceQueryWindow } from "@/utils/rum/traceWindow";
import { normalizeTraceId, rumFieldEqualsAnySql, traceIdLookupVariants } from "@/utils/rum/fields";

const SEARCH_STREAM_NOT_FOUND = 20002;

export interface TraceCorrelationData {
  trace_id: string;
  session_id: string | null;
  rum_events: any[];
  backend_spans: any[];
  has_backend_trace: boolean;
  performance_breakdown: {
    total_duration_ms: number;
    browser_duration_ms: number;
    network_latency_ms: number;
    backend_duration_ms: number;
  } | null;
  /** Where the found spans live, so the trace can be opened; null when none were found. */
  trace_location?: TraceLocationLink | null;
}

export interface CorrelationTimeRange {
  /** µs */
  startTime: number;
  /** µs */
  endTime: number;
}

export interface TraceLocationLink extends CorrelationTimeRange {
  stream: string;
  traceId: string;
}

export default function useTraceCorrelation(
  traceId: Ref<string>,
  t: TranslateFn,
  timeRange?: Ref<CorrelationTimeRange | null>,
) {
  const store = useStore();
  const { getStream } = useStreams(t);
  const { resolveTraceLocation, cancel: cancelTracesStream } = useCorrelatedTracesStream(t);
  const correlationData = ref<TraceCorrelationData | null>(null);
  const isLoading = ref(false);
  const error = ref<Error | null>(null);
  // A kept-alive viewer can ask for another trace before the last answer lands, so only the newest request writes.
  let latestRequest = 0;
  let controller: AbortController | null = null;

  const abortInFlight = () => {
    controller?.abort();
    controller = null;
  };

  if (getCurrentScope()) {
    onScopeDispose(abortInFlight);
  }

  // Callers correlating a specific event (e.g. an error) pass its time
  // range; without one we fall back to the trailing hour.
  const effectiveRange = (): CorrelationTimeRange =>
    timeRange?.value ?? {
      startTime: Date.now() * 1000 - 3600000000,
      endTime: Date.now() * 1000,
    };

  const hasBackendTrace = computed(() => {
    return correlationData.value?.has_backend_trace ?? false;
  });

  const backendSpanCount = computed(() => {
    return correlationData.value?.backend_spans?.length ?? 0;
  });

  const performanceData = computed(() => {
    return correlationData.value?.performance_breakdown ?? null;
  });

  /**
   * Fetch trace correlation data from backend
   * Uses existing searchService.search with _rumdata stream
   */
  const fetchCorrelation = async () => {
    abortInFlight();
    const request = ++latestRequest;
    const isLatest = () => request === latestRequest;
    if (!traceId.value) {
      correlationData.value = null;
      isLoading.value = false;
      return;
    }

    const ctrl = new AbortController();
    controller = ctrl;
    isLoading.value = true;
    error.value = null;

    try {
      const range = effectiveRange();

      // The trace-id column exists under two namespaces (`_o2_` on newer SDKs, `_oo_`
      // on older ones and on everything already ingested). Ask the schema which are
      // present: referencing a column the stream lacks fails the whole query, so a
      // hardcoded name would break correlation for one SDK or the other. The id is
      // matched in both its padded canonical form and the zero-stripped form SDK
      // 0.4.x stored; non-hex ids fall back to an exact match.
      const sanitized = String(traceId.value).replace(/'/g, "''");
      const canonicalTraceId = normalizeTraceId(traceId.value) || sanitized;
      const idVariants = traceIdLookupVariants(traceId.value);
      const rumStream = await getStream("_rumdata", "logs", true);
      if (ctrl.signal.aborted || !isLatest()) return;
      const traceIdPredicate = rumFieldEqualsAnySql(
        rumStream?.schema,
        "trace_id",
        idVariants.length ? idVariants : [sanitized],
      );
      if (!traceIdPredicate) {
        if (isLatest()) correlationData.value = null;
        return;
      }

      const [rumEvents, location] = await Promise.all([
        streamSqlQuery({
          orgId: store.state.selectedOrganization.identifier,
          sql: `select * from _rumdata where ${traceIdPredicate} order by ${store.state.zoConfig.timestamp_column} desc`,
          startTime: range.startTime,
          endTime: range.endTime,
          from: 0,
          size: 100,
          pageType: "logs",
          searchType: "RUM",
          signal: ctrl.signal,
        }),
        resolveTraceLocation(canonicalTraceId, range.startTime, range.endTime),
      ]);
      if (ctrl.signal.aborted || !isLatest()) return;

      let backendSpans: any[] = [];
      let hasTrace = false;

      const tracesStream = location.stream;
      // Spans can start before the RUM event and outlive it, so query the
      // trace's own range where the index knew it.
      const traceWindow = traceQueryWindow(location.range, range.startTime, range.endTime);

      try {
        backendSpans = await streamSqlQuery({
          orgId: store.state.selectedOrganization.identifier,
          sql: `select * from "${tracesStream}" where trace_id = '${canonicalTraceId}' order by start_time`,
          startTime: traceWindow.startTime,
          endTime: traceWindow.endTime,
          from: 0,
          size: 100,
          pageType: "traces",
          searchType: "rum",
          signal: ctrl.signal,
        });
        hasTrace = backendSpans.length > 0;
      } catch (traceError) {
        if (ctrl.signal.aborted || !isLatest()) return;
        const code = (traceError as { response?: { data?: { code?: number } } })?.response?.data
          ?.code;
        // An org without a traces stream has no backend trace to show, which is not a failure.
        if (code !== SEARCH_STREAM_NOT_FOUND && isLatest()) {
          error.value =
            traceError instanceof Error ? traceError : new Error("Backend trace query failed");
        }
      }

      // Calculate performance breakdown
      let performanceBreakdown = null;
      if (rumEvents.length > 0) {
        const resourceEvent = rumEvents.find((e: any) => e.type === "resource");
        if (resourceEvent) {
          const totalDuration = resourceEvent.resource?.duration || 0;
          const backendDuration = backendSpans.reduce(
            (sum: number, span: any) => sum + (span.duration_ms || 0),
            0,
          );

          // Estimate network latency and browser time
          const browserDuration = Math.max(0, totalDuration - backendDuration);
          const networkLatency = Math.floor(totalDuration * 0.1); // Rough estimate

          performanceBreakdown = {
            total_duration_ms: Math.round(totalDuration),
            browser_duration_ms: Math.round(browserDuration),
            network_latency_ms: networkLatency,
            backend_duration_ms: Math.round(backendDuration),
          };
        }
      }

      if (!isLatest()) return;
      correlationData.value = {
        trace_id: canonicalTraceId,
        session_id: rumEvents[0]?.session_id || null,
        rum_events: rumEvents,
        backend_spans: backendSpans,
        has_backend_trace: hasTrace,
        performance_breakdown: performanceBreakdown,
        trace_location: hasTrace
          ? { stream: tracesStream, traceId: canonicalTraceId, ...traceWindow }
          : null,
      };
    } catch (e) {
      if (ctrl.signal.aborted || !isLatest()) return;
      console.error("Failed to fetch trace correlation:", e);
      error.value = e as Error;
      correlationData.value = null;
    } finally {
      if (controller === ctrl) controller = null;
      if (isLatest()) isLoading.value = false;
    }
  };

  const reset = () => {
    abortInFlight();
    latestRequest += 1;
    correlationData.value = null;
    isLoading.value = false;
    error.value = null;
  };

  return {
    correlationData: computed(() => correlationData.value),
    isLoading: computed(() => isLoading.value),
    error: computed(() => error.value),
    hasBackendTrace,
    backendSpanCount,
    performanceData,
    traceLocation: computed(() => correlationData.value?.trace_location ?? null),
    fetchCorrelation,
    reset,
    cancelTracesStream,
  };
}
