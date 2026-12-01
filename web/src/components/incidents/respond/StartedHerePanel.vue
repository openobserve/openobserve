<template>
  <div data-test="incident-started-here">
    <RespondCardState
      :loading="loading || running"
      :error="error || failed"
      skeleton-class="h-30"
      @retry="retry"
    >
      <p v-if="denied" class="text-text-secondary text-compact" role="status">
        {{ t("alerts.incidents.v2.respond.readDenied", { stream: denied }) }}
      </p>
      <p v-else-if="restricted" class="text-text-secondary text-compact">
        {{ t("alerts.incidents.v2.respond.restricted") }}
      </p>
      <template v-else-if="source">
        <pre
          v-if="query && !compact"
          class="bg-surface-subtle border-border-subtle rounded-default border p-2 font-mono text-xs wrap-anywhere whitespace-pre-wrap"
          >{{ query }}</pre>
        <p v-else-if="source.title && !compact" class="text-text-secondary text-compact">
          {{ source.title }}
        </p>
        <div
          v-if="!runNow && source.buckets?.length"
          role="img"
          :aria-label="t('alerts.incidents.v2.respond.started.histogram')"
          class="flex items-end gap-px"
          :class="compact ? 'h-6' : 'mt-2 h-10'"
        >
          <div
            v-for="[minute, count] in source.buckets"
            :key="minute"
            class="flex h-full flex-1 items-end"
          >
            <svg
              class="text-badge-blue-soft-text h-full w-full"
              preserveAspectRatio="none"
              viewBox="0 0 1 100"
              aria-hidden="true"
            >
              <rect
                x="0"
                :y="100 - (count / bucketMax) * 100"
                width="1"
                :height="(count / bucketMax) * 100"
                fill="currentColor"
              />
            </svg>
          </div>
        </div>
        <div
          class="text-text-secondary mt-1 flex flex-wrap justify-between gap-x-2 text-xs tabular-nums"
        >
          <span v-if="footerTime">{{ footerTime }}</span>
          <i18n-t
            v-if="rows !== undefined"
            :keypath="
              runNow && preview?.lowerBound
                ? 'alerts.incidents.v2.respond.started.rowsAtLeast'
                : 'alerts.incidents.v2.respond.started.rows'
            "
            :plural="rows"
            scope="global"
            tag="span"
            class="ms-auto"
          >
            <template #count>
              <strong class="text-text-heading font-semibold">{{ n(rows) }}</strong>
            </template>
          </i18n-t>
        </div>
      </template>
    </RespondCardState>
  </div>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from "vue";
import { DateTime } from "luxon";
import useHttpStreaming from "@/composables/useStreamingSearch";
import search from "@/services/search";
import { useI18nTyped } from "@/types/i18n";
import { respondTime, type StartedHereSource } from "@/utils/incidents/respondAdapter";
import { b64EncodeUnicode, generateTraceContext } from "@/utils/zincutils";
import RespondCardState from "./RespondCardState.vue";

const props = defineProps<{
  source?: StartedHereSource;
  compact?: boolean;
  org: string;
  timezone: string;
  impactStart: number;
  runNow: boolean;
  loading?: boolean;
  error?: boolean;
  restricted?: boolean;
}>();
const emit = defineEmits<{ retry: []; "run-started": [end: number] }>();
const { n, t } = useI18nTyped();
const httpStream = useHttpStreaming();
const running = ref(false);
const failed = ref(false);
const denied = ref("");
const preview = ref<{ start: number; end: number; rows: number; lowerBound: boolean }>();
let cancel: (() => void) | undefined;
let generation = 0;

const query = computed(
  () => props.source?.target?.sql ?? props.source?.target?.promql ?? props.source?.target?.filter,
);
const rows = computed(() => (props.runNow ? preview.value?.rows : props.source?.rows));
const bucketMax = computed(() =>
  Math.max(1, ...(props.source?.buckets ?? []).map(([, count]) => count)),
);
const range = computed(() => {
  const from = props.runNow ? preview.value?.start : props.source?.start;
  const to = props.runNow ? preview.value?.end : props.source?.end;
  if (to === undefined) return undefined;
  const zone = props.timezone;
  const today = DateTime.fromMillis(Date.now(), { zone });
  const end = DateTime.fromMillis(to / 1_000, { zone });
  const start = from === undefined ? undefined : DateTime.fromMillis(from / 1_000, { zone });
  const endFormat =
    end.hasSame(today, "day") || start?.hasSame(end, "day") ? "HH:mm" : "yyyy-MM-dd HH:mm";
  if (!start) return end.toFormat(endFormat);
  return t("alerts.incidents.v2.respond.timeRange", {
    from: start.toFormat(start.hasSame(today, "day") ? "HH:mm" : "yyyy-MM-dd HH:mm"),
    to: end.toFormat(endFormat),
  });
});
const footerTime = computed(() => {
  const detectedAt = props.source?.detectedAt;
  if (props.runNow || detectedAt === undefined) return range.value;
  const detected = t("alerts.incidents.v2.respond.started.detected", {
    time: respondTime(detectedAt, props.timezone),
  });
  return range.value
    ? t("alerts.incidents.v2.respond.join", { first: range.value, second: detected })
    : detected;
});

function clear() {
  generation++;
  cancel?.();
  cancel = undefined;
  preview.value = undefined;
  running.value = false;
  failed.value = false;
  denied.value = "";
}

async function run() {
  clear();
  const target = props.source?.target;
  if (!target || !props.runNow) return;
  const request = generation;
  const org = props.org;
  const start = Math.max(0, props.impactStart - 3_600_000_000);
  const end = Date.now() * 1_000;
  emit("run-started", end);
  running.value = true;
  const finish = (count: number, lowerBound = false) => {
    if (request !== generation) return;
    preview.value = { start, end, rows: count, lowerBound };
    cancel = undefined;
    running.value = false;
  };
  const fail = (status?: number) => {
    if (request !== generation) return;
    if (status === 403 && target.streams.length) denied.value = target.streams.join(", ");
    else failed.value = true;
    cancel = undefined;
    running.value = false;
  };
  if (target.promql) {
    const controller = new AbortController();
    cancel = () => controller.abort();
    try {
      const result: { data: { data?: { result?: { values?: [number, string][] }[] } } } =
        await search.metrics_query_range({
          org_identifier: org,
          query: target.promql,
          start_time: start / 1_000_000,
          end_time: end / 1_000_000,
          step: "60",
          signal: controller.signal,
        });
      finish(
        result.data.data?.result?.reduce(
          (count, series) => count + (series.values?.length ?? 0),
          0,
        ) ?? 0,
      );
    } catch (error) {
      const response =
        error && typeof error === "object" && "response" in error ? error.response : undefined;
      fail(
        response &&
          typeof response === "object" &&
          "status" in response &&
          typeof response.status === "number"
          ? response.status
          : undefined,
      );
    }
    return;
  }

  const traceId = generateTraceContext().traceId;
  cancel = () => httpStream.cancelStreamQueryBasedOnRequestId({ trace_id: traceId, org_id: org });
  const bounds = { start_time: start, end_time: end, from: 0, size: 1 };
  const sql = target.sql;
  const queryReq = sql
    ? {
        query: {
          ...bounds,
          sql: b64EncodeUnicode(sql),
          query_fn: target.function ? b64EncodeUnicode(target.function) : undefined,
          quick_mode: false,
          track_total_hits: true,
        },
        encoding: "base64",
      }
    : { ...bounds, stream_name: target.streams[0], filter: target.filter };
  let total = 0;
  let receivedTotal = false;
  let hits = 0;
  let partial = false;
  try {
    await httpStream.fetchQueryDataWithHttpStream(
      {
        traceId,
        org_id: org,
        type: sql ? "search" : "traces",
        pageType: target.stream_type ?? target.signal,
        searchType: "ui",
        queryReq,
        use_cache: false,
      },
      {
        data: (
          _request: unknown,
          frame: {
            type?: string;
            content?: {
              results?: { total?: number; hits?: unknown[]; is_partial?: boolean };
              status?: number;
              code?: number;
            };
          },
        ) => {
          if (frame.type === "error") {
            fail(frame.content?.status ?? frame.content?.code);
            return;
          }
          const result = frame.content?.results;
          partial ||= result?.is_partial === true;
          if (frame.type === "search_response_metadata" && typeof result?.total === "number") {
            receivedTotal = true;
            total = sql ? total + result.total : Math.max(total, result.total);
          }
          if (Array.isArray(result?.hits)) hits += result.hits.length;
        },
        complete: () => {
          if (failed.value || denied.value) return;
          const count = receivedTotal ? Math.max(total, hits) : hits;
          finish(count, !sql || !receivedTotal || partial);
        },
        error: (_request: unknown, frame: { content?: { status?: number; code?: number } }) =>
          fail(frame.content?.status ?? frame.content?.code),
      },
    );
  } catch {
    fail();
  }
}

function retry() {
  if (props.runNow && failed.value) void run();
  else emit("retry");
}

const targetKey = computed(() => JSON.stringify([props.org, props.source?.target]));
watch(
  [() => props.runNow, targetKey],
  () => {
    if (props.runNow && (query.value || props.source?.target?.signal === "traces")) void run();
    else clear();
  },
  { immediate: true },
);
onScopeDispose(clear);
</script>
