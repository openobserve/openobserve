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
  <div class="h-48 w-full" :data-test="dataTest">
    <ChartRenderer :data="{ options }" />
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent } from "vue";
import { useStore } from "vuex";
import { formatCount } from "@/utils/formatters";
import { formatUtcDay } from "./advisorFormat";

const ChartRenderer = defineAsyncComponent(
  () => import("@/components/dashboards/panels/ChartRenderer.vue"),
);

const props = defineProps<{
  days: { day: number; value: number }[];
  /** The tooltip's line for one day's value. */
  valueLine: (value: number) => string;
  /** A dashed line on the day holding this time, labelled `markLabel`. */
  mark?: number;
  markLabel?: string;
  dataTest?: string;
}>();

const DAY_MICROS = 86_400_000_000;
const store = useStore();

const token = (name: string): string | undefined =>
  getComputedStyle(document.body).getPropertyValue(name).trim() || undefined;

const options = computed(() => {
  void store.state.theme; // getComputedStyle is not reactive, so re-read the tokens on a theme flip.
  const axis = token("--color-text-secondary");
  const grid = token("--color-border-default");
  // A value axis of day indexes, so the mark can fall inside a day at its time.
  return {
    // The extra bottom room keeps the day labels inside the canvas when containLabel measures them short.
    grid: { left: 4, right: 4, top: 12, bottom: 12, containLabel: true },
    tooltip: {
      trigger: "item",
      formatter: (params: { dataIndex: number }) => {
        const point = props.days[params.dataIndex];
        if (!point) return "";
        return `${formatUtcDay(point.day)}<br/>${props.valueLine(point.value)}`;
      },
    },
    xAxis: {
      type: "value",
      min: -0.5,
      max: props.days.length - 0.5,
      interval: 1,
      axisTick: { show: false },
      splitLine: { show: false },
      axisLine: { lineStyle: { color: grid } },
      axisLabel: {
        hideOverlap: true,
        customValues: props.days.map((_, i) => i),
        color: axis,
        formatter: (v: number) => {
          const point = Number.isInteger(v) ? props.days[v] : undefined;
          return point ? formatUtcDay(point.day) : "";
        },
      },
    },
    yAxis: {
      type: "value",
      minInterval: 1,
      splitNumber: 3,
      axisLabel: { color: axis, formatter: (v: number) => formatCount(v) },
      splitLine: { lineStyle: { color: grid, type: "dashed" } },
    },
    series: [
      {
        type: "bar",
        data: props.days.map((d, i) => [i, d.value]),
        barMaxWidth: 48,
        itemStyle: { color: token("--color-accent"), borderRadius: [4, 4, 0, 0] },
        markLine: markLine(token("--color-text-heading")),
      },
    ],
  };
});

/** The mark sits at its time inside the day whose bar holds it. */
function markLine(color: string | undefined) {
  const mark = props.mark;
  if (mark == null) return undefined;
  const index = props.days.findIndex((d) => mark >= d.day && mark < d.day + DAY_MICROS);
  if (index < 0) return undefined;
  return {
    silent: true,
    animation: false,
    symbol: ["none", "none"],
    data: [{ xAxis: index - 0.5 + (mark - props.days[index].day) / DAY_MICROS }],
    label: { show: !!props.markLabel, formatter: props.markLabel, color, position: "insideEndTop" },
    lineStyle: { color, type: "dashed", width: 2 },
  };
}
</script>
