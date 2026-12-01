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

<template>
  <div
    :id="hostId"
    class="z-20 overflow-hidden"
    :class="sheet ? 'fixed inset-0' : 'absolute inset-y-0 end-0 w-73 max-w-full'"
  >
    <ODrawer
      open
      inline
      bleed
      seamless
      :modal="sheet"
      :portal-target="'#' + hostId"
      :width="100"
      :aria-label="t('alerts.incidents.inspector.title')"
      :return-focus-to="() => opener"
      data-test="incident-inspector"
      @update:open="!$event && emit('close')"
    >
      <template #header>
        <h2 class="text-text-heading text-base font-semibold wrap-anywhere">{{ title }}</h2>
        <p v-if="entry" class="text-text-secondary mt-1 text-xs">
          {{
            captureTime !== undefined
              ? t("alerts.incidents.inspector.citedAt", { time: clock(captureTime) })
              : t("alerts.incidents.inspector.cited")
          }}
        </p>
      </template>

      <div class="flex flex-col gap-2.5 px-4 py-3">
        <p v-if="loading" class="text-text-secondary text-xs" role="status">
          {{ t("common.loading") }}
        </p>
        <p v-else-if="!entry && !unverified" class="text-text-secondary text-xs">
          {{ t("alerts.incidents.inspector.noEvidence") }}
        </p>
        <template v-else>
          <p
            v-if="unverified?.description"
            class="text-text-body text-xs wrap-anywhere"
            data-test="incident-inspector-inferred-description"
          >
            {{ unverified.description }}
          </p>
          <div v-if="query" class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span class="me-auto font-medium">{{ t("alerts.incidents.inspector.query") }}</span>
            <OBadge
              v-for="stream in target?.streams"
              :key="stream"
              variant="default-soft"
              size="sm"
              shape="rounded"
            >
              {{ stream }}
            </OBadge>
            <OButton
              variant="ghost"
              size="xs"
              icon-left="content-copy"
              class="max-[47.5rem]:min-h-11"
              @click="copyQuery"
            >
              {{ t("common.copy") }}
            </OButton>
          </div>
          <pre
            v-if="query"
            class="rounded-surface border-border-default bg-surface-subtle text-text-body m-0 overflow-auto border p-2.5 font-mono text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap"
          ><code>{{ query }}</code></pre>

          <div
            v-if="originalWindow"
            class="text-text-secondary flex items-center gap-2 text-xs tabular-nums"
          >
            <OIcon name="event" size="xs" class="shrink-0" />
            <span>{{ absoluteRange(originalWindow) }}</span>
            <span>{{ t("alerts.incidents.inspector.originalRange") }}</span>
          </div>
          <p v-if="!query && target?.streams.length" class="text-text-secondary text-xs">
            {{ target.streams.join(", ") }}
          </p>

          <p
            v-if="replayNotice"
            class="text-text-secondary text-xs"
            role="status"
            data-test="incident-inspector-replay-access"
          >
            {{ replayNotice }}
          </p>
          <div
            v-if="runnable"
            class="rounded-default border-border-subtle bg-surface-subtle flex flex-wrap gap-0.5 border p-0.5"
          >
            <OButton
              data-test="incident-inspector-rerun-original"
              :variant="mode === 'original' ? 'outline-primary' : 'ghost'"
              :aria-pressed="mode === 'original'"
              :disabled="!originalWindow"
              size="xs"
              class="flex-1 max-[47.5rem]:min-h-11"
              @click="run('original')"
            >
              {{ t("alerts.incidents.inspector.original") }}
            </OButton>
            <OButton
              data-test="incident-inspector-run-now"
              :variant="mode === 'now' ? 'outline-primary' : 'ghost'"
              :aria-pressed="mode === 'now'"
              size="xs"
              class="flex-1 max-[47.5rem]:min-h-11"
              @click="run('now')"
            >
              {{ t("alerts.incidents.inspector.runNow") }}
            </OButton>
          </div>

          <div
            v-if="rerunOptions || capturedOptions"
            class="rounded-surface border-border-subtle border px-2 pt-2"
          >
            <span class="text-text-secondary px-1 text-xs">
              {{
                rerunOptions && read.state === "ready"
                  ? t("alerts.incidents.inspector.rerunAt", { time: clock(read.at) })
                  : t("alerts.incidents.inspector.captured")
              }}
            </span>
            <div class="h-26">
              <ChartRenderer
                v-if="rerunOptions"
                :data="{ options: rerunOptions }"
                :label="t('alerts.incidents.inspector.rerun')"
                :context-menu-alert="false"
              />
              <ChartRenderer
                v-else-if="capturedOptions"
                :data="{ options: capturedOptions }"
                data-test="incident-inspector-captured-chart"
                :label="t('alerts.incidents.inspector.captured')"
                :context-menu-alert="false"
              />
            </div>
          </div>

          <div
            v-if="entry"
            class="text-text-secondary border-border-default bg-surface-subtle grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-2 border-b px-2.5 py-1.5 text-xs"
          >
            <span>{{ t("alerts.incidents.inspector.results") }}</span>
            <span>{{ t("alerts.incidents.inspector.matches") }}</span>
          </div>
          <section
            v-if="entry"
            data-test="incident-inspector-captured"
            :aria-label="t('alerts.incidents.inspector.captured')"
            class="flex flex-col gap-0.5 px-2.5 text-xs"
          >
            <div class="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-2">
              <div class="flex flex-wrap items-center gap-1">
                <strong class="text-text-heading">{{
                  t("alerts.incidents.inspector.captured")
                }}</strong>
                <OBadge variant="default-soft" size="sm" shape="rounded">
                  {{ t("alerts.incidents.inspector.kept") }}
                </OBadge>
              </div>
              <span
                v-if="capturedCount"
                class="tabular-nums"
                data-test="incident-inspector-captured-count"
              >
                {{ n(capturedCount.value) }}
              </span>
            </div>
            <p class="text-text-secondary tabular-nums">
              {{
                captureTime === undefined
                  ? t("alerts.incidents.inspector.duration", { duration: entry.duration_ms })
                  : t("alerts.incidents.inspector.capturedDuration", {
                      time: clock(captureTime),
                      duration: entry.duration_ms,
                    })
              }}
            </p>
            <p v-if="capturedSummary.description" class="text-text-body wrap-anywhere">
              {{ capturedSummary.description }}
            </p>
            <p v-if="coverageLine" class="text-text-secondary tabular-nums">{{ coverageLine }}</p>
            <p v-if="observedFrom !== undefined" class="text-text-secondary tabular-nums">
              {{ t("alerts.incidents.inspector.coverageObserved", { time: clock(observedFrom) }) }}
            </p>
          </section>

          <section
            v-if="read.state !== 'idle'"
            class="flex flex-col gap-1 px-2.5 text-xs"
            aria-live="polite"
          >
            <strong v-if="read.state !== 'ready'" class="text-text-heading">
              {{ t("alerts.incidents.inspector.rerun") }}
            </strong>
            <p v-if="read.state === 'loading'" class="text-text-secondary">
              {{ t("common.loading") }}
            </p>
            <p v-else-if="read.state === 'error'" class="text-status-error-text" role="alert">
              {{ errorText }}
            </p>
            <template v-else-if="read.state === 'ready'">
              <div class="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-2">
                <div class="flex flex-wrap items-center gap-1">
                  <strong class="text-text-heading">{{
                    t("alerts.incidents.inspector.rerun")
                  }}</strong>
                  <OBadge v-if="countComparison" variant="default-soft" size="sm" shape="rounded">
                    {{ countComparison }}
                  </OBadge>
                </div>
                <span class="tabular-nums" data-test="incident-inspector-rerun-count">{{
                  resultCount
                }}</span>
              </div>
              <p v-if="resultPartial" class="text-text-secondary">
                {{ t("alerts.incidents.inspector.partial") }}
              </p>
              <ul v-if="resultWarnings.length" class="text-text-secondary">
                <li v-for="warning in resultWarnings" :key="warning">{{ warning }}</li>
              </ul>
              <AssistantResultTable
                v-if="textRows.length && !rerunOptions"
                :rows="textRows"
                :label="t('alerts.incidents.inspector.rerun')"
                data-test="incident-inspector-rerun-rows"
              />
            </template>
          </section>
          <OBadge
            v-if="isVerified"
            variant="blue-soft"
            size="sm"
            shape="rounded"
            class="self-start"
          >
            {{ t("alerts.incidents.inspector.observed") }}
          </OBadge>
          <RespondAiBadge
            v-else
            :label="t('alerts.incidents.inspector.inferred')"
            class="self-start"
          />
        </template>
      </div>

      <template v-if="destination" #footer>
        <div class="flex justify-end">
          <OButton
            :as="RouterLink"
            :to="destination.route"
            variant="outline"
            size="sm"
            icon-left="open-in-new"
            class="max-[47.5rem]:min-h-11"
          >
            {{ t(`alerts.incidents.rcaSummary.${outboundLabel[destination.page]}`) }}
          </OButton>
        </div>
      </template>
    </ODrawer>
  </div>
</template>

<script setup lang="ts">
import { useMediaQuery } from "@vueuse/core";
import type { EChartsOption, LineSeriesOption } from "echarts";
import { DateTime } from "luxon";
import { computed, defineAsyncComponent, ref, useId, watch } from "vue";
import { RouterLink } from "vue-router";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import RespondAiBadge from "@/components/incidents/respond/RespondAiBadge.vue";
import { rcaSeriesName } from "@/components/ai-assistant/rca/useRcaEvidenceResult";
import { useThemeRevision } from "@/composables/useTheme";
import type {
  RcaEvidenceCapture,
  RcaEvidenceEntry,
  RcaUnverifiedCitation,
} from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { chartColor, chartGridLine, chartTextColor } from "@/utils/chartTheme";
import { copyToClipboard } from "@/utils/clipboard";
import { incidentZoneLabel } from "@/utils/incidents/incidentClock";
import { rcaEvidenceLink, rcaEvidenceQuery } from "@/utils/incidents/rcaEvidenceLinks";
import { rcaEvidenceTitle } from "@/utils/incidents/rcaSummary";
import { parseCapturedEvidenceSummary } from "./investigatePresentation";
import {
  evidenceResultRows,
  originalEvidenceWindow,
  runnableEvidence,
  useEvidenceRerun,
  type EvidenceWindow,
  type PrometheusSeries,
} from "./useEvidenceRerun";

const ChartRenderer = defineAsyncComponent(
  () => import("@/components/dashboards/panels/ChartRenderer.vue"),
);
const AssistantResultTable = defineAsyncComponent(
  () => import("@/components/ai-assistant/evidence/AssistantResultTable.vue"),
);

const props = withDefaults(
  defineProps<{
    entry?: RcaEvidenceEntry;
    unverified?: RcaUnverifiedCitation;
    org: string;
    incident: string;
    back: string;
    timezone: string;
    impactStart: number;
    phone: boolean;
    rerunOnOpen?: boolean;
    verified?: boolean;
    onset?: number;
    capturedAt?: number;
    capturedOutput?: string;
    loading?: boolean;
  }>(),
  { verified: undefined },
);

const emit = defineEmits<{ close: [] }>();

const hostId = useId();
const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
const narrow = useMediaQuery("(max-width: 47.5rem)");
const sheet = computed(() => props.phone || narrow.value);
const { n, t } = useI18nTyped();
const themeRevision = useThemeRevision();
const { state: read, run: rerun, reset } = useEvidenceRerun();
const mode = ref<"original" | "now">("original");
const range = ref<EvidenceWindow>();

const isVerified = computed(() => props.verified ?? Boolean(props.entry?.citations.length));
const title = computed(
  () =>
    props.entry?.citations.find((citation) => citation.title)?.title ??
    props.entry?.citations.find((citation) => citation.observation)?.observation ??
    (props.entry ? rcaEvidenceTitle(props.entry) : undefined) ??
    props.unverified?.title ??
    t("alerts.incidents.inspector.title"),
);
const captureTime = computed(() => props.entry?.capture?.captured_at_us ?? props.capturedAt);
const replayNotice = computed(() => {
  const access = props.entry?.replay_access;
  if (access?.status === "unavailable") return t("alerts.incidents.inspector.replayUnavailable");
  if (access?.status !== "denied") return "";
  const slots = access.denied_streams?.map(({ slot }) => `#${slot}`) ?? [];
  return slots.length
    ? t("alerts.incidents.inspector.deniedSlots", { slots: slots.join(", ") }, slots.length)
    : t("alerts.incidents.inspector.deniedUnknown");
});
const target = computed(() => props.entry?.link);
const query = computed(() =>
  target.value ? rcaEvidenceQuery(target.value) : props.unverified?.query,
);
const originalWindow = computed(() => originalEvidenceWindow(target.value));
const runnable = computed(
  () =>
    (props.entry?.replay_access?.status ?? "allowed") === "allowed" &&
    runnableEvidence(target.value),
);
const outboundLabel = {
  logs: "openInLogs",
  metrics: "openInMetrics",
  traces: "openInTraces",
} as const;
const destination = computed(() =>
  target.value
    ? rcaEvidenceLink({ ...target.value, ...range.value }, props.org, {
        incident: props.incident,
        back: props.back,
        original: originalWindow.value,
        runNow: mode.value === "now",
      })
    : null,
);

const local = (us: number) => DateTime.fromMillis(us / 1000, { zone: props.timezone });
const clock = (us: number) => local(us).toFormat("HH:mm");
function clockRange(start: number, end: number) {
  const from = local(start);
  const to = local(end);
  const format = from.hasSame(to, "day") ? "HH:mm" : "dd LLL HH:mm";
  return t("alerts.incidents.v2.respond.timeRange", {
    from: from.toFormat(format),
    to: to.toFormat(format),
  });
}
function absoluteRange({ start_us, end_us }: EvidenceWindow) {
  const from = local(start_us);
  const to = local(end_us);
  const zone = incidentZoneLabel(to, t) ?? props.timezone;
  if (start_us === end_us) {
    const micros = String(start_us % 1_000_000)
      .padStart(6, "0")
      .replace(/0+$/, "");
    const time = from.toFormat("dd LLL yyyy, HH:mm:ss") + (micros ? `.${micros}` : "");
    return t("alerts.incidents.inspector.absoluteInstant", { time, zone });
  }
  return t("alerts.incidents.inspector.absoluteRange", {
    from: from.toFormat("dd LLL yyyy, HH:mm"),
    to: to.toFormat(from.hasSame(to, "day") ? "HH:mm" : "dd LLL yyyy, HH:mm"),
    zone,
  });
}

const coverageLine = computed(() => {
  const coverage = props.entry?.coverage;
  if (!coverage) return "";
  const parts = [];
  const asked = coverage.requested_window;
  if (asked?.start_us !== undefined && asked.end_us !== undefined)
    parts.push(
      t("alerts.incidents.inspector.coverageAsked", {
        range: clockRange(asked.start_us, asked.end_us),
      }),
    );
  const got = coverage.effective_window;
  if (got)
    parts.push(
      t("alerts.incidents.inspector.coverageGot", { range: clockRange(got.start, got.end) }),
    );
  if (coverage.is_partial && coverage.has_more)
    parts.push(t("alerts.incidents.inspector.coveragePartialMore"));
  else if (coverage.is_partial) parts.push(t("alerts.incidents.inspector.coveragePartial"));
  else if (coverage.has_more) parts.push(t("alerts.incidents.inspector.coverageMore"));
  return parts.join(" · ");
});
const observedFrom = computed(() =>
  isVerified.value ? props.entry?.coverage?.observed_from_us : undefined,
);

function copyQuery() {
  if (query.value) {
    void copyToClipboard(query.value, t, {
      successMessage: t("alerts.incidents.rcaSummary.queryCopied"),
      errorMessage: t("alerts.incidents.rcaSummary.queryCopyFailed"),
    });
  }
}

function run(window: "original" | "now") {
  if (!target.value || !runnable.value) return;
  const nextRange =
    window === "original"
      ? originalWindow.value
      : { start_us: Math.max(0, props.impactStart - 3_600_000_000), end_us: Date.now() * 1000 };
  if (!nextRange || (window === "now" && nextRange.end_us <= nextRange.start_us)) return;
  mode.value = window;
  range.value = nextRange;
  void rerun(props.org, target.value, nextRange);
}

watch(
  [() => props.org, () => props.incident, () => props.entry?.call_id, () => props.rerunOnOpen],
  () => {
    reset();
    mode.value = "original";
    range.value = undefined;
    if (props.rerunOnOpen) run("original");
  },
  { immediate: true },
);

const errorText = computed(() => {
  if (read.value.state !== "error") return "";
  if (read.value.error === "denied") {
    const streams = target.value?.streams.join(", ");
    return streams
      ? t("alerts.incidents.inspector.denied", { stream: streams })
      : t("alerts.incidents.inspector.deniedUnknown");
  }
  return read.value.error === "missingField"
    ? t("alerts.incidents.inspector.missingField")
    : t("alerts.incidents.inspector.failed");
});
const capturedSummary = computed(() =>
  parseCapturedEvidenceSummary(props.entry?.result_summary ?? ""),
);
const capturedCount = computed(() => {
  const count = props.entry?.capture?.match_count;
  return count === undefined
    ? capturedSummary.value.count
    : { value: count, unit: "matches" as const };
});
const countUnit = { sql: "rows", traces: "traces", promql: "samples" } as const;

function sqlMatchCount(sql: string, rows: Record<string, unknown>[]) {
  // Only the plain count and its time histogram expose event totals as COUNT(*) values.
  const timeBucket = String.raw`histogram\(\s*_timestamp(?:\s*,\s*'[^']+')?\s*\)\s+as\s+\w+\s*,\s*`;
  const count = String.raw`count\(\s*\*\s*\)(?:\s+as\s+(?:"(\w+)"|(\w+)))?`;
  const select = new RegExp(String.raw`^\s*select\s+(?:${timeBucket})?${count}\s+from\s`, "i");
  const match = sql.match(select);
  if (!match || /\b(?:having|limit|offset|union|join|cube|rollup|grouping)\b/i.test(sql)) {
    return undefined;
  }
  const key = match[1] ?? match[2] ?? "count(*)";
  let total = 0;
  for (const row of rows) {
    const value = row[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return undefined;
    total += value;
  }
  return Number.isSafeInteger(total) ? total : undefined;
}

const comparableResultCount = computed(() => {
  if (read.value.state !== "ready") return undefined;
  const { result } = read.value;
  const captured = capturedCount.value;
  if (!captured) return undefined;
  if (captured.unit === countUnit[result.kind]) return result.count;
  if (
    captured.unit === "matches" &&
    result.kind === "sql" &&
    target.value?.sql &&
    !result.partial &&
    result.rows.length === result.count
  ) {
    return sqlMatchCount(target.value.sql, result.rows);
  }
  return undefined;
});
const resultCount = computed(() => {
  if (read.value.state !== "ready") return "";
  if (comparableResultCount.value !== undefined) return n(comparableResultCount.value);
  const { count, kind } = read.value.result;
  return t(`alerts.incidents.inspector.${countUnit[kind]}`, { count: n(count) }, count);
});
const countComparison = computed(() => {
  const captured = capturedCount.value;
  const count = comparableResultCount.value;
  const coverage = props.entry?.coverage;
  const actual = coverage?.effective_window;
  const window = originalWindow.value;
  if (
    !captured ||
    count === undefined ||
    mode.value !== "original" ||
    resultPartial.value ||
    coverage?.is_partial ||
    coverage?.has_more ||
    coverage?.insufficient ||
    (coverage?.page_offset ?? 0) > 0 ||
    (actual && (!window || actual.start !== window.start_us || actual.end !== window.end_us))
  )
    return "";
  return t(
    count === captured.value
      ? "alerts.incidents.inspector.sameCount"
      : "alerts.incidents.inspector.differentCount",
  );
});
const resultPartial = computed(
  () =>
    read.value.state === "ready" &&
    read.value.result.kind !== "promql" &&
    read.value.result.partial,
);
const resultWarnings = computed(() =>
  read.value.state === "ready" && read.value.result.kind !== "promql"
    ? read.value.result.warnings
    : [],
);

const textRows = computed(() => evidenceResultRows(read.value));

type PlotLine = { name: string; points: [number, number][] };

function rowSeries(rows: Record<string, unknown>[], window: EvidenceWindow): PlotLine[] {
  const columns = Object.keys(rows[0] ?? {});
  const time =
    columns.find((column) => column === "_timestamp" || column === "timestamp") ??
    columns.find((column) =>
      rows.every(
        (row) =>
          typeof row[column] === "string" && /^\d{4}-\d\d-\d\d[T ]/.test(String(row[column])),
      ),
    );
  if (!time || columns.length !== 2) return [];
  const value = columns.find((column) => column !== time);
  if (!value) return [];
  const points = rows.flatMap<[number, number]>((row) => {
    const ts = row[time];
    const at =
      typeof ts === "number"
        ? ts
        : typeof ts === "string"
          ? DateTime.fromISO(ts.replace(" ", "T"), { zone: "utc" }).toMillis() * 1000
          : NaN;
    const count = row[value];
    return at >= window.start_us &&
      at <= window.end_us &&
      typeof count === "number" &&
      Number.isFinite(count)
      ? [[at, count]]
      : [];
  });
  return points.length ? [{ name: value, points: points.sort((a, b) => a[0] - b[0]) }] : [];
}

function promSeries(series: PrometheusSeries[], window: EvidenceWindow): PlotLine[] {
  return series.flatMap((line) => {
    const points = (line.values ?? []).flatMap<[number, number]>(([time, raw]) => {
      const at = Math.round(time * 1_000_000);
      const value = Number(raw);
      return at >= window.start_us && at <= window.end_us && Number.isFinite(value)
        ? [[at, value]]
        : [];
    });
    return points.length ? [{ name: rcaSeriesName(line.metric), points }] : [];
  });
}

function capturedSeries(output: string, window: EvidenceWindow): PlotLine[] {
  try {
    const outer: unknown = JSON.parse(output);
    const parsed: unknown = typeof outer === "string" ? JSON.parse(outer) : outer;
    if (!parsed || typeof parsed !== "object") return [];
    if ("hits" in parsed && Array.isArray(parsed.hits))
      return rowSeries(
        parsed.hits.filter(
          (row): row is Record<string, unknown> =>
            row !== null && typeof row === "object" && !Array.isArray(row),
        ),
        window,
      );
    const data =
      "data" in parsed && parsed.data && typeof parsed.data === "object" ? parsed.data : parsed;
    if ("result" in data && Array.isArray(data.result)) return promSeries(data.result, window);
  } catch {
    return [];
  }
  return [];
}

function storedSeries(
  series: NonNullable<RcaEvidenceCapture["series"]>,
  window: EvidenceWindow,
): PlotLine[] {
  return series.flatMap((line, index) => {
    const points = line.points.flatMap<[number, number]>(({ ts, value }) =>
      ts >= window.start_us && ts <= window.end_us && Number.isFinite(value) ? [[ts, value]] : [],
    );
    return points.length ? [{ name: line.label ?? String(index + 1), points }] : [];
  });
}

function valueAxis(lines: PlotLine[]) {
  let min = 0;
  let max = 0;
  for (const { points } of lines) {
    for (const [, value] of points) {
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
  }
  const peak = Math.max(-min, max) || 1;
  const magnitude = 10 ** Math.floor(Math.log10(peak)) || peak;
  const bound = (Math.ceil((peak / magnitude) * 2) / 2) * magnitude;
  const lower = min < 0 ? -bound : 0;
  const upper = max > 0 || min === 0 ? bound : 0;
  return { min: lower, max: upper, interval: (upper - lower) / 2 };
}

function chartOptions(lines: PlotLine[], window: EvidenceWindow): EChartsOption | undefined {
  if (!lines.length) return;
  void themeRevision.value;
  const axis = chartTextColor();
  const grid = chartGridLine();
  const tone = chartColor("--color-status-negative");
  const onset = props.onset;
  const span = window.end_us - window.start_us;
  const ticks =
    span > 0 ? [0, 1, 2, 3].map((i) => (window.start_us + (i * span) / 3) / 1000) : undefined;
  const marked = onset !== undefined && onset >= window.start_us && onset <= window.end_us;
  return {
    animation: false,
    grid: { left: 28, right: 10, top: 22, bottom: 20 },
    tooltip: { trigger: "axis", confine: true },
    xAxis: {
      type: "time",
      min: window.start_us === window.end_us ? undefined : window.start_us / 1000,
      max: window.start_us === window.end_us ? undefined : window.end_us / 1000,
      axisTick: { customValues: ticks },
      axisLabel: {
        color: axis,
        customValues: ticks,
        hideOverlap: true,
        formatter: (ms: number) => clock(ms * 1000),
      },
      axisLine: { lineStyle: { color: grid } },
    },
    yAxis: {
      type: "value",
      ...valueAxis(lines),
      axisLabel: { color: axis, hideOverlap: true },
      splitLine: { lineStyle: { color: grid } },
    },
    series: lines.map<LineSeriesOption>((line, index) => ({
      name: line.name,
      type: "line",
      color: index === 0 ? tone : chartColor(`--color-chart-series-${index}`),
      symbol: line.points.length > 1 ? "none" : "circle",
      areaStyle: lines.length === 1 ? { opacity: 0.08 } : undefined,
      data: line.points.map(([at, value]) => [at / 1000, value]),
      markLine:
        marked && index === 0
          ? {
              symbol: "none",
              label: {
                formatter: t("alerts.incidents.inspector.onset", { time: clock(onset) }),
                color: axis,
                position: "end",
                align: onset - window.start_us > span / 2 ? "right" : "left",
              },
              lineStyle: { color: tone, type: "dashed" },
              data: [{ xAxis: onset / 1000 }],
            }
          : undefined,
    })),
  };
}

const rerunOptions = computed(() => {
  const window = range.value;
  if (read.value.state !== "ready" || !window) return;
  const { result } = read.value;
  if (result.kind === "traces") return;
  return chartOptions(
    result.kind === "promql" ? promSeries(result.series, window) : rowSeries(result.rows, window),
    window,
  );
});
const capturedOptions = computed(() => {
  const at = captureTime.value;
  const stored = props.entry?.capture?.series;
  if (!originalWindow.value || at === undefined || (!stored?.length && !props.capturedOutput))
    return;
  const window = {
    ...originalWindow.value,
    end_us: Math.min(originalWindow.value.end_us, at),
  };
  if (window.end_us <= window.start_us) return;
  const lines = stored?.length
    ? storedSeries(stored, window)
    : capturedSeries(props.capturedOutput ?? "", window);
  return chartOptions(lines, window);
});
</script>
