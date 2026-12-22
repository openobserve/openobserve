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
import { raw, type I18nText } from "@/types/i18n";
import OText from "@/lib/core/Typography/OText.vue";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { utilizationTint } from "./useHostsList";

const props = defineProps<{
  /** A percentage, 0 to 100. */
  value: number | null;
  /** Used of total, shown under the percentage. */
  absolute?: I18nText;
  tip?: I18nText;
  metric: "cpu" | "memory" | "disk";
  hostName: string;
}>();

// The bar and the number read the same tint, so the two can never disagree.
const tint = computed(() => utilizationTint(props.value));

const TEXT_CLASS = { critical: "text-error font-medium", warn: "text-warning", "": "" };
const BAR_VARIANT = { critical: "danger", warn: "warning", "": "default" } as const;
</script>

<template>
  <div
    class="relative w-full min-w-0"
    :data-test="`hosts-cell-${metric}-${hostName}`"
    :data-tint="tint"
  >
    <!-- One box for the whole cell: a tooltip opens from the element right before it. -->
    <div class="flex w-full min-w-0 flex-col items-end">
      <div class="flex w-full min-w-0 items-center justify-end gap-2">
        <OProgressBar
          v-if="value != null"
          size="xs"
          class="min-w-0 flex-1"
          :value="value / 100"
          :variant="BAR_VARIANT[tint]"
          :data-test="`hosts-bar-${metric}-${hostName}`"
        />
        <span class="shrink-0 tabular-nums" :class="TEXT_CLASS[tint]">{{
          value == null ? raw("—") : raw(`${Math.round(value)}%`)
        }}</span>
      </div>
      <OText
        v-if="absolute"
        variant="meta"
        class="text-2xs tabular-nums"
        :data-test="`hosts-${metric}-absolute-${hostName}`"
        >{{ absolute }}</OText
      >
      <span v-if="tip" class="sr-only">{{ tip }}</span>
    </div>
    <OTooltip v-if="tip" :content="tip" />
  </div>
</template>
