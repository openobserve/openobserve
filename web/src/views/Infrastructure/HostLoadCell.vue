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

<script setup lang="ts">
import { computed } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import OSparkline from "@/lib/data/Sparkline/OSparkline.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { timestampToTimezoneDate } from "@/utils/timezone";
import {
  TREND_MAX,
  TREND_POINTS,
  trendMinuteUs,
  trendWindow,
  type LoadTrend,
  type TrendState,
} from "./hostsLoadTrend";
import { hasCurrentSample, isBetweenSamples, type HostRow } from "./hostsModel";

const props = defineProps<{
  row: HostRow;
  trend: LoadTrend | null;
  trendState: TrendState;
  /** The Load 15m query failed, so a missing value does not mean a silent host. */
  loadFailed: boolean;
  /** The end of the time range, µs. */
  endUs: number;
  timezone: string;
}>();

const { t } = useI18nTyped();

const perCore = (value: number) => t("infra.hosts.perCore", { value: value.toFixed(2) });

const print = ({ latest, perCore: divided }: LoadTrend) =>
  divided ? perCore(latest) : raw(latest.toFixed(2));

const time = (us: number) =>
  raw(timestampToTimezoneDate(Math.floor(us / 1000), props.timezone, "HH:mm"));

const betweenSamples = computed(
  () => props.row.load == null && isBetweenSamples(props.row, props.endUs),
);

// The window can still hold a silent host's last bars, but its newest value is no longer current.
const current = computed(
  () =>
    props.row.status !== "INACTIVE" &&
    (props.row.load != null || (props.loadFailed && hasCurrentSample(props.row, props.endUs))),
);

const shown = computed(() => (current.value ? props.trend : null));

// Judged as printed, or a 0.996 would read "1.00" without the colour.
// Unless the values are proven to be per core, 1.0 marks nothing worth a warning.
const high = computed(() => !!shown.value?.perCore && Number(shown.value.latest.toFixed(2)) >= 1);

const title = computed(() =>
  shown.value?.perCore === false ? t("infra.hosts.trendTitleRaw") : t("infra.hosts.trendTitle"),
);

const value = computed(() => {
  if (shown.value) return print(shown.value);
  if (props.row.loadPerCore != null) return perCore(props.row.loadPerCore);
  return raw(props.row.load == null ? "—" : props.row.load.toFixed(2));
});

const lines = computed(() => {
  const trend = shown.value;
  if (!trend) return [];
  const { start } = trendWindow(props.endUs);
  return [
    t("infra.hosts.trendPeak", {
      peak: trend.peak.toFixed(2),
      time: time(trend.peakUs),
      latest: trend.latest.toFixed(2),
    }),
    t("infra.hosts.trendWindow", {
      from: time(trendMinuteUs(start, 0)),
      to: time(trendMinuteUs(start, TREND_POINTS - 1)),
    }),
    ...(trend.perCore ? [t("infra.hosts.trendScale")] : []),
    t("infra.hosts.trendCut"),
    trend.perCore ? t("infra.hosts.trendSortPerCore") : t("infra.hosts.trendSort"),
  ];
});

const note = computed(() => {
  if (betweenSamples.value) return t("infra.hosts.betweenSamples");
  const settled = props.trendState === "ready" || props.trendState === "error";
  if (!settled) return undefined;
  if (props.row.load != null) return t("infra.hosts.trendUnavailable");
  if (props.loadFailed && props.row.status !== "INACTIVE") return t("infra.hosts.loadUnavailable");
  return undefined;
});
</script>

<template>
  <div class="relative w-full min-w-0" :data-test="`hosts-cell-load-${row.host_name}`">
    <!-- One box for the whole cell: a tooltip opens from the element right before it. -->
    <div class="flex w-full min-w-0 items-center justify-end gap-2">
      <OSparkline
        v-if="shown"
        :points="shown.points"
        shape="bar"
        :max="TREND_MAX"
        :tone="high ? 'warning' : 'default'"
        size="sm"
        :aria-label="title"
        :data-test="`hosts-load-trend-${row.host_name}`"
      />
      <span
        class="shrink-0 tabular-nums"
        :class="high ? 'text-status-warning-text' : ''"
        :data-test="`hosts-load-value-${row.host_name}`"
        >{{ value }}</span
      >
      <span v-if="lines.length || note" class="sr-only">{{
        lines.length ? raw(lines.join(" ")) : note
      }}</span>
    </div>
    <OTooltip v-if="lines.length" max-width="24rem">
      <template #content>
        <span class="flex flex-col gap-1">
          <span class="font-semibold">{{ title }}</span>
          <span v-for="line in lines" :key="line">{{ line }}</span>
        </span>
      </template>
    </OTooltip>
    <OTooltip v-else-if="note" :content="note" />
  </div>
</template>
