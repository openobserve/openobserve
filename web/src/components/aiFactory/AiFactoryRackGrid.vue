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

<!--
  The rack grid: one cell per rack, coloured by its worst GPU state. A cell
  click selects the rack. ChartRenderer rather than PanelSchemaRenderer,
  because the schema renderer does not re-emit chart clicks.
-->
<template>
  <div class="flex flex-col gap-2" data-test="ai-factory-rack-grid">
    <div :style="{ height: `${height}px` }">
      <ChartRenderer
        :data="chartData"
        :label="t('aiFactory.overview.racks.title')"
        @click="onClick"
      />
    </div>
    <div class="text-text-secondary flex flex-wrap gap-x-3 text-xs">
      <span v-for="state in GPU_STATES" :key="state" class="inline-flex items-center gap-1">
        <span
          class="rounded-default inline-block size-2"
          :style="{ background: stateColorVar(state) }"
        />
        {{ t(`aiFactory.states.${state}`) }}
      </span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent } from "vue";

import { useAiFactoryChartTheme } from "@/composables/aiFactory/useAiFactoryChartTheme";
import { GPU_STATES, type GpuState } from "@/services/ai_factory";
import { useI18nTyped } from "@/types/i18n";
import { gridColumns, rackGridOption, type RackCell } from "@/utils/aiFactory/charts";
import { formatCount, stateColorVar } from "@/utils/aiFactory/format";

const ChartRenderer = defineAsyncComponent(
  () => import("@/components/dashboards/panels/ChartRenderer.vue"),
);

const props = defineProps<{
  racks: { rack: string; worst_state: GpuState; gpu_count: number }[];
}>();

const emit = defineEmits<{ (e: "select", rack: string): void }>();

const { t } = useI18nTyped();
const theme = useAiFactoryChartTheme();

const cells = computed<RackCell[]>(() =>
  props.racks.map((r) => ({ rack: r.rack, state: r.worst_state, gpuCount: r.gpu_count })),
);

const height = computed(() => {
  const cols = gridColumns(cells.value.length);
  return Math.max(96, Math.ceil(cells.value.length / cols) * 44);
});

const chartData = computed(() => ({
  options: rackGridOption(
    cells.value,
    theme.value,
    (cell) =>
      `${cell.rack}<br/>${t(`aiFactory.states.${cell.state}`)} · ${t("aiFactory.overview.racks.gpusIn", { count: formatCount(cell.gpuCount) })}`,
  ),
}));

const onClick = (params: unknown) => {
  const rack = (params as { name?: string; data?: { name?: string } })?.name;
  if (rack) emit("select", rack);
};
</script>
