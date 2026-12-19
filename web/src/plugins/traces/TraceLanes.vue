<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<!-- Uses the sidebar's correlation service, so it is locked without that license. -->
<template>
  <div
    v-if="access.visible && !access.allowed"
    class="border-border-default flex h-7 shrink-0 items-center border-t text-xs"
    data-test="trace-lanes-locked"
  >
    <div
      class="text-text-secondary flex shrink-0 items-center gap-1 px-2"
      :style="{ width: labelWidth + 'px' }"
    >
      <OIcon name="lock" size="xs" class="text-warning-600" />
      {{ t("requestTimeline.logsAndMetrics") }}
    </div>
    <div class="flex min-w-0 flex-1 px-2">
      <OButton variant="link" class="min-w-0" @click="openUpgradeDialog">
        <span class="truncate">{{ t("requestTimeline.locked") }}</span>
      </OButton>
    </div>
  </div>
  <div v-else-if="lanes.length" class="shrink-0" data-test="trace-lanes">
    <div
      v-for="lane in lanes"
      :key="lane.key"
      class="border-border-default text-2xs flex h-6 items-center border-t"
      :data-test="`trace-lane-${lane.kind}`"
    >
      <OTruncatedText
        class="text-text-secondary shrink-0 px-2"
        :style="{ width: labelWidth + 'px' }"
      >
        {{ lane.label }}
      </OTruncatedText>
      <div class="relative h-full" :style="{ width: `calc(100% - ${labelWidth}px)` }">
        <template v-if="lane.kind === 'logs'">
          <button
            v-for="(tick, i) in lane.ticks.filter((tick) => inAxis(tick.atUs))"
            :key="i"
            type="button"
            class="absolute top-1 bottom-1 w-0.5 -translate-x-1/2 p-0"
            :class="tick.color ? '' : 'bg-text-secondary'"
            :style="{ left: pct(tick.atUs) + '%', backgroundColor: tick.color || undefined }"
            :aria-label="tick.text"
            data-test="trace-lane-log-tick"
            @click="emit('open-logs', { spanId: tick.spanId, timestampUs: tick.atUs })"
          >
            <OTooltip :content="raw(tick.text)" />
          </button>
        </template>
        <template v-else-if="lane.kind === 'pod'">
          <div
            class="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full opacity-60"
            :class="POD_BAR[lane.state]"
          />
          <!-- The restart estimate can sit in the pad after the spans: pin it to the axis edge. -->
          <div
            v-if="lane.atUs !== null && props.axisDurationUs > 0"
            class="bg-text-heading ring-surface-base absolute top-0 bottom-0 w-0.5 -translate-x-1/2 ring-1"
            :style="{ left: clampedPct(lane.atUs) + '%' }"
            data-test="trace-lane-pod-restart"
          />
          <span
            class="bg-surface-base text-text-body absolute end-1 top-1/2 -translate-y-1/2 px-1"
            :data-test="`trace-lane-pod-${lane.state}`"
            >{{ t(POD_LABEL[lane.state]) }}</span
          >
        </template>
        <template v-else>
          <svg
            class="text-theme-accent absolute inset-0 h-full w-full"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
          >
            <polyline
              :points="polyline(lane)"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              vector-effect="non-scaling-stroke"
            />
          </svg>
          <span
            class="bg-surface-base text-text-body absolute end-1 top-1/2 -translate-y-1/2 px-1"
            >{{ t("requestTimeline.metricMax", { value: formatLargeNumber(lane.max) }) }}</span
          >
        </template>
      </div>
    </div>
  </div>
  <div
    v-else-if="status !== 'idle' && status !== 'loading'"
    class="border-border-default text-2xs text-text-secondary flex h-6 shrink-0 items-center border-t"
    :data-test="`trace-lanes-${status}`"
  >
    <div class="shrink-0 px-2" :style="{ width: labelWidth + 'px' }">
      {{ t("requestTimeline.logsAndMetrics") }}
    </div>
    <span class="min-w-0 flex-1 truncate px-2">
      {{ t(status === "failed" ? "requestTimeline.lanesFailed" : "requestTimeline.lanesEmpty") }}
    </span>
  </div>
</template>

<script lang="ts">
import { LIVE_STALE_TIME } from "@/composables/query/cachePolicy";
import { onQueryPurge } from "@/composables/query/queryClient";
import type { CorrelationResponse } from "@/services/service_streams";
import type { I18nText } from "@/types/i18n";
import type { PodState } from "./timeAttribution";

interface LogTick {
  atUs: number;
  color: string;
  text: string;
  spanId: string;
}

type Lane =
  | { kind: "logs"; key: string; label: I18nText; ticks: LogTick[] }
  | { kind: "pod"; key: string; label: I18nText; pod: string; state: PodState; atUs: number | null }
  | { kind: "metric"; key: string; label: I18nText; points: [number, number][]; max: number };

interface LanesLoadResult {
  lanes: Lane[];
  podStates: { pod: string; state: PodState }[];
  failed: boolean;
}

interface SharedLanesLoad {
  key: string;
  promise: Promise<LanesLoadResult>;
  controller: AbortController;
  subscribers: number;
}

interface SharedCorrelationLoad {
  promise: Promise<CorrelationResponse | null>;
  controller: AbortController;
  waiters: number;
}

const LANES_CACHE_MAX = 50;
const CORRELATION_CACHE_MAX = 100;
const lanesCache = new Map<string, { expiresAt: number; result: LanesLoadResult }>();
const lanesInFlight = new Map<string, SharedLanesLoad>();
const traceCorrelationCache = new Map<
  string,
  { expiresAt: number; value: CorrelationResponse | null }
>();
const traceCorrelationInFlight = new Map<string, SharedCorrelationLoad>();
let lanesCacheGen = 0;

function setBounded<T>(map: Map<string, T>, key: string, value: T, max: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function clearTraceLanesCache(): void {
  lanesCacheGen++;
  for (const entry of lanesInFlight.values()) entry.controller.abort();
  lanesInFlight.clear();
  lanesCache.clear();
  for (const entry of traceCorrelationInFlight.values()) entry.controller.abort();
  traceCorrelationInFlight.clear();
  traceCorrelationCache.clear();
}

onQueryPurge(clearTraceLanesCache);
</script>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped, type I18nKey } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import searchService from "@/services/search";
import useHttpStreaming from "@/composables/useStreamingSearch";
import { isCancelledRequest } from "@/utils/isCancelledRequest";
import type { StreamInfo } from "@/services/service_streams";
import { useServiceCorrelation } from "@/composables/useServiceCorrelation";
import { useLockedAffordance } from "@/composables/useLockedAffordance";
import { useEnterpriseUpgradeDialog } from "@/composables/useEnterpriseUpgradeDialog";
import {
  buildStreamFilterCondition,
  correlationWindow,
  quoteSqlIdentifier,
} from "@/utils/telemetryCorrelation";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import {
  resolveLogSeverity,
  severityIndicatorColor,
  SEVERITY_MESSAGE_FIELDS,
} from "@/utils/logs/statusParser";
import { escapeLabel, queryText } from "@/views/Infrastructure/kubernetes2/kubernetesQueries";
import { parseVector } from "@/views/Infrastructure/kubernetes2/kubernetesModel";
import { b64EncodeUnicode, formatLargeNumber, generateTraceContext } from "@/utils/zincutils";
import { createStreamingHits, mergeHits } from "@/utils/traces/streamingHits";
import { IncompleteSearchError, searchFailed } from "@/utils/searchComplete";
import type { StreamEnd } from "@/composables/useStreamingSearch";
import { spanTimeBounds } from "./threadView.utils";
import {
  criticalPathServices,
  firstRestartUs,
  spanPod,
  type CriticalService,
} from "./timeAttribution";

const props = defineProps<{
  /** Spans whose services and pods the lanes cover; their bounds are the data window. */
  spans: any[];
  streamName: string;
  axisStartUs: number;
  axisDurationUs: number;
  labelWidth: number;
}>();
const emit = defineEmits<{
  (e: "open-logs", payload: { spanId: string; timestampUs: number }): void;
  (e: "pod-state", payload: { pod: string; state: PodState }): void;
}>();

const MAX_SERVICES = 3;
const MAX_PODS = 2;
// Split between oldest and newest lines so a busy trace shows ticks at both ends.
const LOG_LINES = 200;
// Restart counters are scraped every 15–60 s, so look a minute past the spans.
const POD_PAD_US = 60_000_000;
// A fixed metric per span type so a lane reads the same on every trace.
const LANE_METRICS = {
  db: ["postgresql_database_locks", "postgresql_backends"],
  service: ["k8s_pod_memory_working_set", "k8s_pod_cpu_usage"],
} as const;

const POD_BAR: Record<PodState, string> = {
  healthy: "bg-success-600",
  restarted: "bg-warning-600",
  oomKilled: "bg-error-600",
};
const POD_LABEL: Record<PodState, I18nKey> = {
  healthy: "requestTimeline.podHealthy",
  restarted: "requestTimeline.podRestarted",
  oomKilled: "requestTimeline.podOomKilled",
};

const { t } = useI18nTyped();
const store = useStore();
const access = useLockedAffordance("correlation");
const { open: openUpgradeDialog } = useEnterpriseUpgradeDialog();
const { findRelatedTelemetry } = useServiceCorrelation();
const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();

const lanes = ref<Lane[]>([]);
/** idle: nothing to load; empty / failed: loaded with no lane (failed: a query errored). */
const status = ref<"idle" | "loading" | "ready" | "empty" | "failed">("idle");
const org = () => store.state.selectedOrganization.identifier;

const pct = (us: number) => ((us - props.axisStartUs) / props.axisDurationUs) * 100;
const inAxis = (us: number) => props.axisDurationUs > 0 && pct(us) >= 0 && pct(us) <= 100;
const clampedPct = (us: number) => Math.min(100, Math.max(0, pct(us)));

function polyline(lane: Extract<Lane, { kind: "metric" }>) {
  return lane.points
    .map(([atUs, value]) => `${pct(atUs)},${95 - (lane.max ? value / lane.max : 0) * 90}`)
    .join(" ");
}

/** A stream's filters as `field = value` pairs, wildcards and internal fields dropped. */
const filterPairs = (stream: StreamInfo) =>
  Object.entries(stream.filters ?? {}).filter(
    ([field, value]) => value && value !== SELECT_ALL_VALUE && !field.startsWith("_"),
  );

function runStreamingLogQuery(
  orgId: string,
  sql: string,
  from: number,
  to: number,
  size: number,
  signal: AbortSignal,
): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const queryTraceId = generateTraceContext().traceId;
    const step = createStreamingHits();
    let incomplete = false;
    let accumulated: Record<string, unknown>[] = [];
    const metadataHits: Record<string, unknown>[] = [];
    const useBase64 = Boolean(store.state.zoConfig?.sql_base64_enabled);

    const onAbort = () => {
      cancelStreamQueryBasedOnRequestId({ trace_id: queryTraceId, org_id: orgId });
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const detach = () => signal.removeEventListener("abort", onAbort);

    fetchQueryDataWithHttpStream(
      {
        queryReq: {
          query: {
            sql: useBase64 ? b64EncodeUnicode(sql) : sql,
            start_time: from,
            end_time: to,
            from: 0,
            size,
          },
          ...(useBase64 ? { encoding: "base64" } : {}),
        },
        type: "search",
        pageType: "logs",
        searchType: "ui",
        traceId: queryTraceId,
        org_id: orgId,
      },
      {
        data: (
          _payload: unknown,
          response: { type?: string; content?: { results?: { hits?: Record<string, unknown>[] } } },
        ) => {
          if (searchFailed(response?.content?.results)) incomplete = true;
          const hits: Record<string, unknown>[] = response?.content?.results?.hits ?? [];
          const merge = step(response);
          if (!hits.length) return;
          if (response.type === "search_response_hits") {
            accumulated = mergeHits(accumulated, hits, merge);
          } else {
            metadataHits.push(...hits);
          }
        },
        error: (_payload: unknown, err: unknown) => {
          detach();
          reject(err);
        },
        complete: (_payload: unknown, end?: StreamEnd) => {
          detach();
          if (incomplete || end?.partial === true) {
            reject(new IncompleteSearchError("Incomplete stream search"));
            return;
          }
          resolve(accumulated.length > 0 ? accumulated : metadataHits);
        },
      },
    );
  });
}

const CORRELATION_IGNORED_KEYS = new Set([
  "gen_ai_input_messages",
  "gen_ai_output_messages",
  "llm_input",
  "llm_output",
  "span_id",
  "start_time",
  "end_time",
  "duration",
  "_timestamp",
]);

function spanCorrelationFingerprint(span: Record<string, unknown>): string {
  const entries = Object.entries(span)
    .filter(
      ([k, v]) =>
        !CORRELATION_IGNORED_KEYS.has(k) &&
        (typeof v === "string" || typeof v === "number" || typeof v === "boolean"),
    )
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

function correlationKeyForService(
  orgId: string,
  streamName: string,
  traceId: string,
  service: CriticalService,
): string {
  const span = service.span;
  const win = correlationWindow(
    Math.floor(Number(span.start_time) / 1000),
    Math.floor(Number(span.end_time) / 1000),
  );
  return [
    orgId,
    streamName,
    traceId,
    service.service,
    win.start,
    win.end,
    spanCorrelationFingerprint(span),
  ].join("|");
}

function correlateForTrace(
  orgId: string,
  traceId: string,
  service: CriticalService,
  gen: number,
  signal: AbortSignal,
  onFail: (error: unknown) => void,
): Promise<CorrelationResponse | null> {
  if (signal.aborted) return Promise.resolve(null);
  const corrKey = correlationKeyForService(orgId, props.streamName, traceId, service);
  const cached = traceCorrelationCache.get(corrKey);
  if (cached && cached.expiresAt > Date.now()) {
    traceCorrelationCache.delete(corrKey);
    traceCorrelationCache.set(corrKey, cached);
    return Promise.resolve(cached.value);
  }
  let entry = traceCorrelationInFlight.get(corrKey);
  if (entry) {
    entry.waiters++;
  } else {
    const span = service.span;
    const corrController = new AbortController();
    const request = findRelatedTelemetry(
      { timestamp: Number(span.start_time), fields: { ...span }, streamName: props.streamName },
      "traces",
      5,
      props.streamName,
      correlationWindow(
        Math.floor(Number(span.start_time) / 1000),
        Math.floor(Number(span.end_time) / 1000),
      ),
      { orByName: true, signal: corrController.signal },
    ).then((result) => {
      const data = result?.correlationData ?? null;
      if (!corrController.signal.aborted && gen === lanesCacheGen) {
        setBounded(
          traceCorrelationCache,
          corrKey,
          { expiresAt: Date.now() + LIVE_STALE_TIME, value: data },
          CORRELATION_CACHE_MAX,
        );
      }
      return data;
    });
    entry = { promise: request, controller: corrController, waiters: 1 };
    traceCorrelationInFlight.set(corrKey, entry);
    const trackedEntry = entry;
    request
      .finally(() => {
        if (traceCorrelationInFlight.get(corrKey) === trackedEntry) {
          traceCorrelationInFlight.delete(corrKey);
        }
      })
      .catch(() => {});
  }

  const activeEntry = entry;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    signal.removeEventListener("abort", onCallerAbort);
    activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
    if (activeEntry.waiters === 0) {
      activeEntry.controller.abort();
      if (traceCorrelationInFlight.get(corrKey) === activeEntry) {
        traceCorrelationInFlight.delete(corrKey);
      }
    }
  };
  const onCallerAbort = () => release();
  signal.addEventListener("abort", onCallerAbort, { once: true });

  return activeEntry.promise
    .finally(() => release())
    .catch((error) => {
      onFail(error);
      return null;
    });
}

type Correlated = { service: CriticalService; data: CorrelationResponse | null };

async function loadLogs(
  orgId: string,
  correlated: Correlated[],
  from: number,
  to: number,
  signal: AbortSignal,
  onFail: (error: unknown) => void,
) {
  const ts = store.state.zoConfig.timestamp_column || "_timestamp";
  const seen = new Set<string>();
  const queries = correlated.flatMap(({ service, data }) =>
    (data?.related_streams.logs ?? [])
      .filter((stream) => {
        const key = stream.stream_name + JSON.stringify(stream.filters ?? {});
        // A stream with no filters would bring every log line of the window.
        if (seen.has(key) || !filterPairs(stream).length) return false;
        seen.add(key);
        return true;
      })
      .map((stream) => ({ service, stream })),
  );
  if (!queries.length) return null;

  const pages = await Promise.all(
    queries.flatMap(({ service, stream }) => {
      const where = filterPairs(stream).map(([field, value]) =>
        buildStreamFilterCondition(stream, field, value),
      );
      return (["ASC", "DESC"] as const).map((order) => {
        const sql = `SELECT * FROM ${quoteSqlIdentifier(stream.stream_name)} WHERE ${where.join(" AND ")} ORDER BY ${quoteSqlIdentifier(ts)} ${order}`;
        return runStreamingLogQuery(orgId, sql, from, to, LOG_LINES / 2, signal)
          .then((hits) =>
            hits.map((hit: Record<string, unknown>): LogTick => {
              const severity = resolveLogSeverity(hit);
              const line = SEVERITY_MESSAGE_FIELDS.map((f) => hit[f]).find(Boolean) ?? "";
              return {
                atUs: Number(hit[ts]),
                color: severity.level === "unknown" ? "" : severityIndicatorColor(severity),
                text: `${service.service} ${line}`,
                spanId: String(service.span.span_id),
              };
            }),
          )
          .catch((error) => {
            onFail(error);
            return [] as LogTick[];
          });
      });
    }),
  );
  // A short window returns the same lines from both ends.
  const byLine = new Map<string, LogTick>();
  for (const tick of pages.flat()) byLine.set(`${tick.atUs}\u0000${tick.text}`, tick);
  const ticks = [...byLine.values()];
  if (!ticks.length) return null;
  const services = [...new Set(queries.map(({ service }) => service.service))].join(", ");
  return {
    kind: "logs",
    key: "logs",
    label: t("requestTimeline.logsLane", { services }),
    ticks,
  } satisfies Lane;
}

async function loadMetric(
  orgId: string,
  { service, data }: Correlated,
  from: number,
  to: number,
  signal: AbortSignal,
  onFail: (error: unknown) => void,
) {
  const metrics = data?.related_streams.metrics ?? [];
  const type = service.span.db_system || service.span.db_system_name ? "db" : "service";
  const stream = LANE_METRICS[type]
    .map((name) => metrics.find((m) => m.stream_name === name))
    .find(Boolean);
  if (!stream) return null;
  const labels = filterPairs(stream)
    .map(([label, value]) => `${label}="${escapeLabel(value)}"`)
    .join(",");
  try {
    const res = await searchService.metrics_query_range({
      org_identifier: orgId,
      signal,
      query: `max(${stream.stream_name}{${labels}})`,
      start_time: from,
      end_time: to,
      step: `${Math.max(1, Math.ceil((to - from) / 30_000_000))}s`,
    });
    const points = (res?.data?.data?.result?.[0]?.values ?? [])
      .map(([sec, value]: [number, string]) => [Number(sec) * 1_000_000, Number(value)])
      .filter(([, value]: number[]) => Number.isFinite(value)) as [number, number][];
    if (!points.length) return null;
    return {
      kind: "metric",
      key: `metric-${service.service}`,
      label: raw(`${service.service} ${stream.stream_name}`),
      points,
      max: Math.max(...points.map(([, value]) => value)),
    } satisfies Lane;
  } catch (error) {
    onFail(error);
    return null;
  }
}

/** Healthy, restarted or OOMKilled from kube-state-metrics, the data the Kubernetes pages read. */
async function loadPod(
  orgId: string,
  pod: string,
  from: number,
  to: number,
  signal: AbortSignal,
  onFail: (error: unknown) => void,
) {
  const matchers = {
    ksm: `pod="${escapeLabel(pod)}"`,
    kubelet: `k8s_pod_name="${escapeLabel(pod)}"`,
  };
  try {
    const [restarts, reasons] = await Promise.all([
      searchService.metrics_query_range({
        org_identifier: orgId,
        signal,
        query: queryText("P7", matchers),
        start_time: from - POD_PAD_US,
        end_time: to + POD_PAD_US,
        step: "15s",
      }),
      searchService.metrics_query({
        org_identifier: orgId,
        signal,
        query: encodeURIComponent(queryText("P3", matchers)),
        end_time: to + POD_PAD_US,
      }),
    ]);
    const series = restarts?.data?.data?.result ?? [];
    if (!series.length) return null;
    const atUs = firstRestartUs(series, from, to + POD_PAD_US);
    const oom = parseVector(reasons).some((s) => s.metric.reason === "OOMKilled");
    const state: PodState = atUs === null ? "healthy" : oom ? "oomKilled" : "restarted";
    return {
      kind: "pod",
      key: `pod-${pod}`,
      label: t("requestTimeline.podLane", { pod }),
      pod,
      state,
      atUs,
    } satisfies Lane;
  } catch (error) {
    onFail(error);
    return null;
  }
}

let generation = 0;
let activeLoad: SharedLanesLoad | null = null;

function releaseActiveLoad(): void {
  if (!activeLoad) return;
  const entry = activeLoad;
  activeLoad = null;
  entry.subscribers = Math.max(0, entry.subscribers - 1);
  if (entry.subscribers === 0) {
    entry.controller.abort();
    if (lanesInFlight.get(entry.key) === entry) lanesInFlight.delete(entry.key);
  }
}

onUnmounted(() => {
  generation++;
  releaseActiveLoad();
});

function applyLanesResult(result: LanesLoadResult): void {
  lanes.value = result.lanes;
  status.value = result.lanes.length ? "ready" : result.failed ? "failed" : "empty";
  for (const podState of result.podStates) emit("pod-state", podState);
}

async function load() {
  const current = ++generation;
  releaseActiveLoad();
  lanes.value = [];
  status.value = "idle";
  const bounds = spanTimeBounds(props.spans);
  if (!access.value.allowed || !bounds || !props.streamName) return;

  const orgId = org();
  const traceId = String(props.spans[0]?.trace_id ?? "");
  const from = Math.floor(bounds.startNs / 1000);
  const to = Math.ceil(bounds.endNs / 1000);
  const services = criticalPathServices(props.spans).slice(0, MAX_SERVICES);
  // Pods of the busiest services first, so a step's lane shows the pod that held its time.
  const pods = [...new Set([...services.map((s) => spanPod(s.span)), ...props.spans.map(spanPod)])]
    .filter(Boolean)
    .slice(0, MAX_PODS);
  const cacheKey = [
    orgId,
    props.streamName,
    traceId,
    from,
    to,
    services.map((s) => correlationKeyForService(orgId, props.streamName, traceId, s)).join(","),
    pods.join(","),
  ].join("|");

  const cacheGen = lanesCacheGen;
  const cached = lanesCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    lanesCache.delete(cacheKey);
    lanesCache.set(cacheKey, cached);
    applyLanesResult(cached.result);
    return;
  }

  status.value = "loading";
  let shared = lanesInFlight.get(cacheKey);
  if (shared) {
    shared.subscribers++;
  } else {
    const controller = new AbortController();
    const { signal } = controller;
    const promise = (async (): Promise<LanesLoadResult> => {
      let failed = false;
      const onFail = (error: unknown) => {
        if (!signal.aborted && !isCancelledRequest(error)) failed = true;
      };
      const [correlated, podLanes] = await Promise.all([
        Promise.all(
          services.map((service) =>
            correlateForTrace(orgId, traceId, service, cacheGen, signal, onFail).then((data) => ({
              service,
              data,
            })),
          ),
        ),
        Promise.all(pods.map((pod) => loadPod(orgId, pod, from, to, signal, onFail))),
      ]);
      if (signal.aborted) return { lanes: [], podStates: [], failed: false };
      const [logLane, metricLanes] = await Promise.all([
        loadLogs(orgId, correlated, from, to + 1, signal, onFail),
        Promise.all(correlated.map((c) => loadMetric(orgId, c, from, to, signal, onFail))),
      ]);
      const builtLanes = [logLane, ...podLanes, ...metricLanes].filter(
        (lane): lane is Lane => !!lane,
      );
      const podStates = podLanes
        .filter((lane): lane is Extract<Lane, { kind: "pod" }> => !!lane)
        .map((lane) => ({ pod: lane.pod, state: lane.state }));
      const result: LanesLoadResult = { lanes: builtLanes, podStates, failed };
      if (!signal.aborted && cacheGen === lanesCacheGen && !failed) {
        setBounded(
          lanesCache,
          cacheKey,
          { expiresAt: Date.now() + LIVE_STALE_TIME, result },
          LANES_CACHE_MAX,
        );
      }
      return result;
    })();
    promise
      .finally(() => {
        if (lanesInFlight.get(cacheKey)?.promise === promise) lanesInFlight.delete(cacheKey);
      })
      .catch(() => {});
    shared = { key: cacheKey, promise, controller, subscribers: 1 };
    lanesInFlight.set(cacheKey, shared);
  }

  activeLoad = shared;
  const result = await shared.promise;
  if (activeLoad === shared) {
    activeLoad = null;
    shared.subscribers = Math.max(0, shared.subscribers - 1);
  }
  if (
    current !== generation ||
    shared.controller.signal.aborted ||
    org() !== orgId ||
    cacheGen !== lanesCacheGen
  ) {
    return;
  }
  applyLanesResult(result);
}

// Reload when stream, access, bounds, pods, or critical-path service correlation attributes change.
const loadKey = computed(() => {
  const bounds = spanTimeBounds(props.spans);
  const traceId = String(props.spans[0]?.trace_id ?? "");
  const services = criticalPathServices(props.spans).slice(0, MAX_SERVICES);
  const pods = [...new Set([...services.map((s) => spanPod(s.span)), ...props.spans.map(spanPod)])]
    .filter(Boolean)
    .slice(0, MAX_PODS);
  const corrSig = services
    .map((s) => correlationKeyForService(org(), props.streamName, traceId, s))
    .join(",");
  return `${props.streamName}|${access.value.allowed}|${props.spans.length}|${bounds?.startNs ?? 0}|${bounds?.endNs ?? 0}|${pods.join(",")}|${corrSig}`;
});
watch(loadKey, load, { immediate: true });
</script>
