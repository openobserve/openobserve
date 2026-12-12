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
import { raw, useI18nTyped } from "@/types/i18n";
import { formatCount } from "@/utils/formatters";
import { formatUtcDay } from "./advisorFormat";

const ChartRenderer = defineAsyncComponent(
  () => import("@/components/dashboards/panels/ChartRenderer.vue"),
);

const props = defineProps<{ days: { day: number; queries: number }[]; dataTest?: string }>();

const { t } = useI18nTyped();
const store = useStore();

const token = (name: string): string | undefined =>
  getComputedStyle(document.body).getPropertyValue(name).trim() || undefined;

const options = computed(() => {
  void store.state.theme; // getComputedStyle is not reactive, so re-read the tokens on a theme flip.
  const axis = token("--color-text-secondary");
  const grid = token("--color-border-default");
  const labels = props.days.map((d) => formatUtcDay(d.day));
  return {
    grid: { left: 4, right: 4, top: 12, bottom: 4, containLabel: true },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "shadow" },
      formatter: (params: { dataIndex: number }[]) => {
        const point = props.days[params[0]?.dataIndex ?? -1];
        if (!point) return "";
        const count = t(
          "telemetryAdvisor.usage.dayQueries",
          { count: raw(formatCount(point.queries)) },
          point.queries,
        );
        return `${formatUtcDay(point.day)}<br/>${count}`;
      },
    },
    xAxis: {
      type: "category",
      data: labels,
      axisTick: { show: false },
      axisLine: { lineStyle: { color: grid } },
      axisLabel: { hideOverlap: true, color: axis },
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
        data: props.days.map((d) => d.queries),
        barMaxWidth: 48,
        itemStyle: { color: token("--color-accent"), borderRadius: [4, 4, 0, 0] },
      },
    ],
  };
});
</script>
