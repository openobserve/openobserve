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
  A stacked bar of GPU states, worst first, with a legend carrying the value
  and its unit. Used wherever a by_state object is shown.
-->
<template>
  <div class="flex flex-col gap-1.5" data-test="ai-factory-state-bar">
    <div class="bg-surface-subtle flex h-2.5 w-full overflow-hidden rounded-full">
      <div
        v-for="state in GPU_STATES"
        :key="state"
        :style="{ width: `${shareOf(byState[state], total)}%`, background: stateColorVar(state) }"
        :data-test="`ai-factory-state-bar-${state}`"
      />
    </div>
    <div class="text-text-secondary flex flex-wrap gap-x-3 gap-y-0.5 text-xs">
      <span v-for="state in GPU_STATES" :key="state" class="inline-flex items-center gap-1">
        <span
          class="inline-block size-2 rounded-full"
          :style="{ background: stateColorVar(state) }"
        />
        {{ t(`aiFactory.states.${state}`) }}
        <span class="text-text-heading tabular-nums">{{ format(byState[state]) }}</span>
      </span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";

import { GPU_STATES, type ByState } from "@/services/ai_factory";
import { useI18nTyped } from "@/types/i18n";
import {
  formatCount,
  formatGpuHours,
  shareOf,
  stateColorVar,
  sumStates,
} from "@/utils/aiFactory/format";

const props = withDefaults(defineProps<{ byState: ByState; unit?: "gpus" | "gpu_hours" }>(), {
  unit: "gpus",
});

const { t } = useI18nTyped();

const total = computed(() => sumStates(props.byState));
const format = (value: number | null | undefined) =>
  props.unit === "gpus" ? formatCount(value) : formatGpuHours(value);
</script>
