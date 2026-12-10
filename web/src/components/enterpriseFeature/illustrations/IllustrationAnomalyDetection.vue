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
    data-test="enterprise-feature-illustration-anomaly-detection"
  >
    <div
      class="border-border-default bg-surface-base rounded-default grid grid-cols-1 overflow-hidden border @2xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]"
    >
      <div
        class="border-border-default flex min-w-0 flex-col gap-1 border-b p-2 @2xl:border-e @2xl:border-b-0"
      >
        <div class="text-text-secondary flex items-center gap-1.5 px-2 py-1 text-xs font-semibold">
          <OIcon name="query-stats" size="xs" />
          {{ t(`${KEY}.tabTitle`) }}
        </div>
        <div role="group" :aria-label="t(`${KEY}.listLabel`)" class="flex flex-col gap-1">
          <OButton
            v-for="config in CONFIGS"
            :key="config.id"
            variant="row"
            block
            :aria-pressed="selectedId === config.id"
            class="rounded-default! h-auto! items-start! justify-start! border px-2! py-2! whitespace-normal!"
            :class="selectedId === config.id ? 'border-accent bg-accent/10' : 'border-transparent'"
            :data-test="`enterprise-feature-illustration-config-${config.id}`"
            @click="selectedId = config.id"
          >
            <span class="flex min-w-0 flex-1 flex-col gap-1 text-start">
              <span class="flex items-center justify-between gap-2">
                <span class="text-text-heading truncate text-sm leading-tight font-semibold">
                  {{ config.name }}
                </span>
                <OTag type="alertStatus" :value="config.status" />
              </span>
              <span class="text-text-secondary flex flex-wrap items-center gap-x-2 text-xs">
                <span>{{ config.stream }}</span>
                <span>
                  {{ t(`${KEY}.checkEvery`) }}
                  {{ t(`${KEY}.frequencyMins`, { count: config.frequency }) }}
                </span>
              </span>
            </span>
          </OButton>
        </div>
      </div>

      <div
        class="flex min-w-0 flex-col gap-3 p-3"
        role="region"
        :aria-label="t(`${KEY}.detailLabel`)"
        aria-live="polite"
        data-test="enterprise-feature-illustration-detail"
      >
        <div class="flex flex-wrap items-center gap-2">
          <h3 class="text-text-heading me-auto text-sm font-semibold">{{ selected.name }}</h3>
          <OTag type="alertStatus" :value="selected.status" />
        </div>

        <div
          class="border-border-default rounded-default flex flex-col gap-2 border px-3 py-2"
          :data-test="`enterprise-feature-illustration-strip-${selected.state}`"
        >
          <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <OTag
              :variant="STRIP_CHIP[selected.state].variant"
              :dot="selected.state === 'ongoing'"
              :label="t(`${KEY}.strip.${STRIP_CHIP[selected.state].key}`)"
              size="sm"
            />
            <template v-if="selected.state === 'ongoing'">
              <span class="text-text-heading font-semibold">
                {{ t(`${KEY}.strip.for`, { duration }) }}
              </span>
              <span class="text-text-secondary">
                {{ t(`${KEY}.strip.since`, { time: selected.since }) }}
              </span>
            </template>
            <span v-else class="text-text-heading">{{ stripMessage }}</span>
          </div>
          <dl
            v-if="selected.readings"
            class="flex flex-wrap gap-x-4 gap-y-1"
            data-test="enterprise-feature-illustration-readings"
          >
            <div v-for="reading in readings" :key="reading.key" class="flex flex-col">
              <dt class="text-text-secondary text-xs">{{ reading.label }}</dt>
              <dd
                class="text-sm font-semibold tabular-nums"
                :class="reading.error ? 'text-status-error-text' : 'text-text-heading'"
              >
                {{ reading.value }}
              </dd>
            </div>
          </dl>
        </div>

        <div class="flex min-w-0 flex-col gap-1">
          <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span class="text-text-heading text-xs font-semibold">
              {{ t(`${KEY}.chartTitle`) }}
            </span>
            <ul v-if="chart" class="text-text-secondary flex items-center gap-3 text-xs">
              <li class="flex items-center gap-1">
                <span class="bg-accent h-0.5 w-3" aria-hidden="true" />
                {{ t(`${KEY}.series.value`) }}
              </li>
              <li class="flex items-center gap-1">
                <span class="bg-border-strong/40 h-2 w-3" aria-hidden="true" />
                {{ t(`${KEY}.series.expectedRange`) }}
              </li>
              <li v-if="chart.flagged.length" class="flex items-center gap-1">
                <span class="bg-error-500 h-2 w-2 rounded-full" aria-hidden="true" />
                {{ t(`${KEY}.series.anomaly`) }}
              </li>
            </ul>
          </div>
          <svg
            v-if="chart"
            viewBox="0 0 400 80"
            class="w-full"
            fill="none"
            role="img"
            :aria-label="t(`${KEY}.chartHint`)"
            data-test="enterprise-feature-illustration-chart"
          >
            <polygon :points="chart.band" class="fill-border-strong/40" />
            <polyline :points="chart.line" class="stroke-accent" stroke-width="1.5" />
            <circle
              v-for="point in chart.flagged"
              :key="point.x"
              :cx="point.x"
              :cy="point.y"
              r="3.5"
              class="fill-error-500"
              data-test="enterprise-feature-illustration-flagged"
            />
          </svg>
          <div
            v-else
            class="border-border-default text-text-secondary rounded-default flex h-18 items-center justify-center border border-dashed text-xs"
            data-test="enterprise-feature-illustration-no-results"
          >
            {{ t(`${KEY}.noResults`) }}
          </div>
        </div>

        <dl class="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
          <div v-for="fact in facts" :key="fact.key" class="flex min-w-0 justify-between gap-2">
            <dt class="text-text-secondary shrink-0">{{ fact.label }}</dt>
            <dd class="text-text-heading truncate font-medium">{{ fact.value }}</dd>
          </div>
        </dl>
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
import { useI18nTyped } from "@/types/i18n";

type ConfigId = "checkoutVolume" | "paymentsLatency" | "ordersIngest";
type StripState = "ongoing" | "none" | "learning";

interface ConfigData {
  id: ConfigId;
  name: string;
  stream: string;
  fn: string;
  status: "ready" | "training";
  state: StripState;
  frequency: number;
  periodHours: number;
  lastTrained: string;
  modelVersion: string;
  since: string;
  readings: { actual: string; expected: string; change: string } | null;
  series: { base: readonly number[]; width: number; values: readonly number[] } | null;
}

const KEY = "enterpriseFeature.lockedPage.illustration.anomalyDetection";
const EMPTY = "—";
const CHART_WIDTH = 400;
const CHART_HEIGHT = 80;
const CHART_PAD = 8;

const STRIP_CHIP = {
  ongoing: { key: "ongoing", variant: "error-soft" },
  none: { key: "inRange", variant: "default-soft" },
  learning: { key: "learning", variant: "default-soft" },
} as const;

const CONFIGS: readonly ConfigData[] = [
  {
    id: "checkoutVolume",
    name: "checkout-request-volume",
    stream: "checkout_requests",
    fn: "count",
    status: "ready",
    state: "ongoing",
    frequency: 60,
    periodHours: 12,
    lastTrained: "2026-12-08 21:14:05",
    modelVersion: "3",
    since: "14:05",
    readings: { actual: "1,842.00", expected: "910.00 – 1,320.00", change: "▲ +65.2%" },
    series: {
      base: [40, 38, 36, 35, 36, 40, 48, 56, 64, 68, 70, 68, 66, 64, 62, 60, 58, 56],
      width: 8,
      values: [41, 37, 37, 34, 38, 39, 49, 55, 65, 67, 71, 69, 65, 63, 63, 61, 84, 96],
    },
  },
  {
    id: "paymentsLatency",
    name: "payments-latency-p95",
    stream: "payments_traces",
    fn: "p95",
    status: "ready",
    state: "none",
    frequency: 30,
    periodHours: 6,
    lastTrained: "2026-12-07 03:30:12",
    modelVersion: "2",
    since: "",
    readings: null,
    series: {
      base: [20, 22, 26, 30, 34, 36, 35, 33, 31, 30, 32, 34, 36, 35, 32, 28, 24, 22],
      width: 5,
      values: [21, 23, 25, 31, 33, 37, 36, 32, 30, 31, 33, 33, 37, 34, 31, 29, 25, 21],
    },
  },
  {
    id: "ordersIngest",
    name: "orders-ingest-volume",
    stream: "orders",
    fn: "count",
    status: "training",
    state: "learning",
    frequency: 60,
    periodHours: 12,
    lastTrained: EMPTY,
    modelVersion: EMPTY,
    since: "",
    readings: null,
    series: null,
  },
];

const { t } = useI18nTyped();

const selectedId = ref<ConfigId>("checkoutVolume");

const selected = computed(() => CONFIGS.find((c) => c.id === selectedId.value) ?? CONFIGS[0]!);

const duration = computed(() => t(`${KEY}.strip.durationHm`, { h: 2, m: 10 }));

const stripMessage = computed(() =>
  selected.value.state === "learning"
    ? t(`${KEY}.strip.learningText`)
    : t(`${KEY}.strip.noAnomalies`),
);

const readings = computed(() => {
  const data = selected.value.readings;
  if (!data) return [];
  return [
    { key: "actual", label: t(`${KEY}.strip.actual`), value: data.actual, error: true },
    { key: "expected", label: t(`${KEY}.strip.expected`), value: data.expected, error: false },
    { key: "change", label: t(`${KEY}.strip.change`), value: data.change, error: true },
  ];
});

const facts = computed(() => {
  const config = selected.value;
  return [
    { key: "stream", label: t(`${KEY}.streamName`), value: config.stream },
    { key: "function", label: t(`${KEY}.detectionFunction`), value: config.fn },
    {
      key: "frequency",
      label: t(`${KEY}.checkEvery`),
      value: t(`${KEY}.frequencyMins`, { count: config.frequency }),
    },
    {
      key: "period",
      label: t(`${KEY}.lookBack`),
      value: t(`${KEY}.periodHours`, { count: config.periodHours }),
    },
    { key: "trained", label: t(`${KEY}.lastTrained`), value: config.lastTrained },
    { key: "version", label: t(`${KEY}.modelVersion`), value: config.modelVersion },
  ];
});

const chart = computed(() => {
  const series = selected.value.series;
  if (!series) return null;
  const upper = series.base.map((b) => b + series.width);
  const lower = series.base.map((b) => b - series.width);
  const min = Math.min(...lower, ...series.values);
  const max = Math.max(...upper, ...series.values);
  const step = (CHART_WIDTH - CHART_PAD * 2) / (series.values.length - 1);
  const x = (i: number) => CHART_PAD + i * step;
  const y = (v: number) =>
    CHART_PAD + (1 - (v - min) / (max - min)) * (CHART_HEIGHT - CHART_PAD * 2);
  const pairs = (list: readonly number[]) => list.map((v, i) => `${x(i)},${y(v)}`);
  return {
    band: [...pairs(upper), ...pairs(lower).reverse()].join(" "),
    line: pairs(series.values).join(" "),
    flagged: series.values
      .map((v, i) => ({ x: x(i), y: y(v), out: v > upper[i]! || v < lower[i]! }))
      .filter((p) => p.out),
  };
});
</script>
