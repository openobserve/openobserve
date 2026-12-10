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
    role="group"
    :aria-label="t(`${KEY}.label`)"
    class="@container text-start"
    data-test="enterprise-feature-illustration-correlation"
  >
    <div
      class="border-border-default bg-surface-base rounded-default grid grid-cols-1 overflow-hidden border @2xl:grid-cols-[minmax(0,4fr)_minmax(0,8fr)]"
    >
      <div
        class="border-border-default flex min-w-0 flex-col gap-1 border-b p-2 @2xl:border-e @2xl:border-b-0"
      >
        <div class="text-text-secondary px-2 py-1 text-xs font-semibold">
          {{ t(`${KEY}.listTitle`) }}
        </div>
        <div role="group" :aria-label="t(`${KEY}.listTitle`)" class="flex flex-col gap-1">
          <OButton
            v-for="service in services"
            :key="service.id"
            variant="row"
            block
            :aria-pressed="selectedId === service.id"
            class="rounded-default! h-auto! items-start! justify-start! border px-2! py-2! whitespace-normal!"
            :class="selectedId === service.id ? 'border-accent bg-accent/10' : 'border-transparent'"
            :data-test="`enterprise-feature-illustration-service-${service.id}`"
            @click="selectedId = service.id"
          >
            <span
              class="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full"
              :class="HEALTH_DOT_CLASS[service.health]"
              aria-hidden="true"
            />
            <span class="flex min-w-0 flex-1 flex-col gap-1 text-start">
              <span class="text-text-heading text-sm leading-tight font-semibold">
                {{ service.name }}
              </span>
              <span class="text-text-secondary text-xs">{{ service.healthLabel }}</span>
            </span>
          </OButton>
        </div>
      </div>

      <div
        class="flex min-h-72 min-w-0 flex-col gap-3 p-3"
        aria-live="polite"
        data-test="enterprise-feature-illustration-detail"
      >
        <div class="flex items-center gap-2">
          <OIcon name="link" size="md" class="text-text-secondary shrink-0" />
          <div class="flex min-w-0 flex-col">
            <h3 class="text-text-heading text-sm font-semibold">
              {{ t(`${KEY}.title`, { service: selected.name }) }}
            </h3>
            <span class="text-text-secondary text-xs">
              {{
                t(`${KEY}.timeRange`, {
                  start: RANGE.start,
                  end: RANGE.end,
                  minutes: RANGE.minutes,
                })
              }}
            </span>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <span class="text-text-secondary text-xs">{{ t(`${KEY}.correlatedBy`) }}</span>
          <ODimensionChip
            v-for="dimension in dimensions"
            :key="dimension.key"
            :dim-key="dimension.key"
            :value="dimension.value"
          />
        </div>

        <div role="group" class="flex flex-wrap gap-2" :aria-label="t(`${KEY}.tabsLabel`)">
          <OButton
            v-for="tab in TABS"
            :key="tab"
            variant="section-chip"
            size="sm"
            :aria-pressed="view === tab"
            :class="view === tab ? 'border-accent! text-accent!' : ''"
            :data-test="`enterprise-feature-illustration-tab-${tab}`"
            @click="view = tab"
          >
            {{ t(`${KEY}.tabs.${tab}`) }}
          </OButton>
        </div>

        <div
          role="region"
          :aria-label="t(`${KEY}.tabs.${view}`)"
          class="flex min-w-0 flex-col gap-2"
          :data-test="`enterprise-feature-illustration-panel-${view}`"
        >
          <template v-if="view === 'logs'">
            <div class="flex flex-col">
              <span class="text-text-heading text-xs font-semibold">
                {{ t(`${KEY}.logsTitle`, { stream: LOG_STREAM }) }}
              </span>
              <span class="text-text-secondary text-xs">
                {{ t(`${KEY}.logsDescription`, { service: selected.name }) }}
              </span>
            </div>
            <table class="w-full table-fixed text-xs">
              <thead>
                <tr class="text-text-secondary border-border-default border-b text-start">
                  <th class="w-28 py-1 pe-2 text-start font-semibold">
                    {{ t(`${KEY}.logColumns.time`) }}
                  </th>
                  <th class="w-14 py-1 pe-2 text-start font-semibold">
                    {{ t(`${KEY}.logColumns.level`) }}
                  </th>
                  <th class="py-1 text-start font-semibold">{{ t(`${KEY}.logColumns.body`) }}</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="row in selected.logs"
                  :key="row.key"
                  class="border-border-default border-b"
                  data-test="enterprise-feature-illustration-log-row"
                >
                  <td class="text-text-secondary py-1.5 pe-2 font-mono">{{ row.time }}</td>
                  <td class="py-1.5 pe-2">
                    <OTag :variant="LEVEL_TAG[row.level]" :label="raw(row.level)" size="sm" />
                  </td>
                  <td class="text-text-body truncate py-1.5" :title="row.body">{{ row.body }}</td>
                </tr>
              </tbody>
            </table>
          </template>

          <ul
            v-else-if="view === 'metrics'"
            class="grid grid-cols-1 gap-2 @lg:grid-cols-3"
            :aria-label="t(`${KEY}.tabs.metrics`)"
          >
            <li
              v-for="metric in selected.metrics"
              :key="metric.stream"
              class="border-border-default rounded-default flex min-w-0 flex-col gap-1 border p-2"
              data-test="enterprise-feature-illustration-metric"
            >
              <span class="text-text-secondary text-xs font-semibold">
                {{ t(`${KEY}.group.${metric.group}`) }}
              </span>
              <span class="text-text-heading truncate text-xs" :title="metric.stream">
                {{ t(`${KEY}.metricsTitle`, { stream: metric.stream }) }}
              </span>
              <svg viewBox="0 0 120 40" class="w-full" fill="none" aria-hidden="true">
                <polyline
                  :points="metric.points"
                  class="stroke-accent"
                  stroke-width="2"
                  stroke-linejoin="round"
                  stroke-linecap="round"
                />
                <line
                  x1="0"
                  y1="39.5"
                  x2="120"
                  y2="39.5"
                  class="stroke-border-default"
                  stroke-width="1"
                />
              </svg>
            </li>
          </ul>

          <template v-else>
            <div class="flex items-center gap-2">
              <OIcon name="hub" size="md" class="text-text-secondary shrink-0" />
              <div class="flex min-w-0 flex-col">
                <span class="text-text-heading text-xs font-semibold">
                  {{ t(`${KEY}.tracesTitle`) }}
                </span>
                <span class="text-text-secondary text-xs">
                  {{ t(`${KEY}.tracesSubtitle`, { service: selected.name }) }}
                </span>
              </div>
              <OTag
                variant="primary-soft"
                class="ms-auto"
                :label="t(`${KEY}.tracesCount`, { count: selected.traces.length })"
                size="sm"
              />
            </div>
            <table class="w-full table-fixed text-xs">
              <thead>
                <tr class="text-text-secondary border-border-default border-b text-start">
                  <th class="w-24 py-1 pe-2 text-start font-semibold">
                    {{ t(`${KEY}.traceColumns.time`) }}
                  </th>
                  <th class="w-20 py-1 pe-2 text-start font-semibold">
                    {{ t(`${KEY}.traceColumns.service`) }}
                  </th>
                  <th class="py-1 pe-2 text-start font-semibold">
                    {{ t(`${KEY}.traceColumns.operation`) }}
                  </th>
                  <th class="w-16 py-1 pe-2 text-start font-semibold">
                    {{ t(`${KEY}.traceColumns.duration`) }}
                  </th>
                  <th class="w-12 py-1 text-start font-semibold">
                    {{ t(`${KEY}.traceColumns.spans`) }}
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="row in selected.traces"
                  :key="row.key"
                  class="border-border-default border-b"
                  data-test="enterprise-feature-illustration-trace-row"
                >
                  <td class="text-text-secondary py-1.5 pe-2 font-mono">{{ row.time }}</td>
                  <td class="text-text-body truncate py-1.5 pe-2">{{ selected.name }}</td>
                  <td class="text-text-body truncate py-1.5 pe-2" :title="row.operation">
                    {{ row.operation }}
                  </td>
                  <td class="text-text-body py-1.5 pe-2 font-mono">{{ row.duration }}</td>
                  <td class="text-text-body py-1.5 font-mono">{{ row.spans }}</td>
                </tr>
              </tbody>
            </table>
          </template>
        </div>
      </div>
    </div>

    <p class="text-text-secondary mt-2 ps-1 text-xs">
      {{ t(`${KEY}.hintLine`) }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import { useI18nTyped, raw } from "@/types/i18n";

type ServiceId = "frontend" | "checkout" | "payments";
type Health = "healthy" | "degraded" | "critical";
type Tab = "logs" | "metrics" | "traces";
type Level = "info" | "warn" | "error";
type RowKey = "a" | "b" | "c";
type MetricGroup = "compute" | "memory" | "network";

interface ServiceData {
  id: ServiceId;
  health: Health;
  logs: readonly { key: RowKey; time: string; level: Level }[];
  traces: readonly { key: RowKey; time: string; duration: string; spans: number }[];
  metrics: readonly (readonly number[])[];
}

const KEY = "enterpriseFeature.lockedPage.illustration.correlation";
const TABS: readonly Tab[] = ["logs", "metrics", "traces"];
const RANGE = { start: "14:10", end: "14:25", minutes: 15 };
const LOG_STREAM = "app_logs";
const DIMENSIONS = [
  { key: "service", value: "" },
  { key: "k8s-namespace", value: "shop" },
] as const;
const METRIC_STREAMS: readonly { stream: string; group: MetricGroup }[] = [
  { stream: "container_cpu_usage_seconds_total", group: "compute" },
  { stream: "container_memory_working_set_bytes", group: "memory" },
  { stream: "container_network_receive_bytes_total", group: "network" },
];
const SPARK_WIDTH = 120;
const SPARK_HEIGHT = 36;

const HEALTH_DOT_CLASS: Record<Health, string> = {
  healthy: "bg-success-500",
  degraded: "bg-warning-500",
  critical: "bg-error-500",
};
const LEVEL_TAG = {
  info: "primary-soft",
  warn: "warning-soft",
  error: "error-soft",
} as const;

const SERVICES: readonly ServiceData[] = [
  {
    id: "frontend",
    health: "healthy",
    logs: [
      { key: "a", time: "14:24:51.302", level: "info" },
      { key: "b", time: "14:24:49.870", level: "info" },
      { key: "c", time: "14:24:47.115", level: "info" },
    ],
    traces: [
      { key: "a", time: "14:24:51.118", duration: "182ms", spans: 12 },
      { key: "b", time: "14:24:49.640", duration: "241ms", spans: 18 },
      { key: "c", time: "14:24:46.902", duration: "96ms", spans: 7 },
    ],
    metrics: [
      [8, 9, 8, 10, 9, 11, 10],
      [20, 21, 21, 22, 22, 23, 23],
      [12, 14, 13, 15, 14, 16, 15],
    ],
  },
  {
    id: "checkout",
    health: "degraded",
    logs: [
      { key: "a", time: "14:24:52.044", level: "error" },
      { key: "b", time: "14:24:49.011", level: "warn" },
      { key: "c", time: "14:24:41.706", level: "info" },
    ],
    traces: [
      { key: "a", time: "14:24:51.940", duration: "3.2s", spans: 24 },
      { key: "b", time: "14:24:48.922", duration: "3.1s", spans: 22 },
      { key: "c", time: "14:24:41.650", duration: "128ms", spans: 9 },
    ],
    metrics: [
      [10, 12, 15, 19, 24, 27, 30],
      [24, 25, 27, 28, 30, 31, 33],
      [14, 15, 18, 21, 25, 26, 28],
    ],
  },
  {
    id: "payments",
    health: "critical",
    logs: [
      { key: "a", time: "14:24:53.218", level: "error" },
      { key: "b", time: "14:24:50.466", level: "warn" },
      { key: "c", time: "14:24:44.803", level: "info" },
    ],
    traces: [
      { key: "a", time: "14:24:53.102", duration: "3.0s", spans: 6 },
      { key: "b", time: "14:24:50.388", duration: "2.9s", spans: 6 },
      { key: "c", time: "14:24:44.760", duration: "74ms", spans: 4 },
    ],
    metrics: [
      [12, 16, 22, 28, 33, 36, 38],
      [28, 30, 33, 36, 38, 40, 41],
      [10, 11, 12, 18, 26, 30, 34],
    ],
  },
];

const { t } = useI18nTyped();

const selectedId = ref<ServiceId>("checkout");
const view = ref<Tab>("logs");

const services = computed(() =>
  SERVICES.map((service) => ({
    ...service,
    name: t(`${KEY}.service.${service.id}`),
    healthLabel: t(`${KEY}.health.${service.health}`),
  })),
);

const selected = computed(() => {
  const service = services.value.find((s) => s.id === selectedId.value) ?? services.value[0]!;
  const base = `${KEY}.log.${service.id}`;
  return {
    ...service,
    logs: service.logs.map((row) => ({ ...row, body: t(`${base}.${row.key}`) })),
    traces: service.traces.map((row) => ({
      ...row,
      operation: t(`${KEY}.operation.${service.id}.${row.key}`),
    })),
    metrics: METRIC_STREAMS.map((metric, index) => ({
      ...metric,
      points: sparkline(service.metrics[index] ?? []),
    })),
  };
});

const dimensions = computed(() =>
  DIMENSIONS.map((dimension) => ({
    key: dimension.key,
    value: dimension.key === "service" ? selected.value.name : dimension.value,
  })),
);

function sparkline(values: readonly number[]): string {
  const max = Math.max(...values, 1);
  const min = Math.min(...values, 0);
  const span = Math.max(max - min, 1);
  const step = SPARK_WIDTH / Math.max(values.length - 1, 1);
  return values
    .map((value, index) => {
      const y = SPARK_HEIGHT - ((value - min) / span) * (SPARK_HEIGHT - 4) + 2;
      return `${(index * step).toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}
</script>
