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
    data-test="logs-drilldown-together"
    class="border-border-default bg-surface-base rounded-default flex shrink-0 flex-col overflow-hidden border"
  >
    <PanelBar class="w-full min-w-0 gap-2">
      <span class="truncate">{{ t("drillDown.together") }}</span>
      <span
        class="text-text-secondary inline-flex shrink-0 cursor-help"
        tabindex="0"
        data-test="logs-drilldown-together-share"
      >
        <OIcon name="info-outline" size="xs" />
        <span class="sr-only">{{ t("drillDown.togetherShare") }}. {{ shareText }}</span>
        <OTooltip>
          <template #content>
            <div>{{ t("drillDown.togetherShare") }}</div>
            <div>{{ shareText }}</div>
          </template>
        </OTooltip>
      </span>
      <span class="flex-1" />
      <OButton
        variant="outline"
        size="chip"
        class="shrink-0"
        data-test="logs-drilldown-together-include-all"
        @click="includeAll"
      >
        {{ t("drillDown.includeAll") }}
      </OButton>
    </PanelBar>
    <div class="flex min-w-0 flex-wrap items-center gap-1.5 p-2">
      <ODimensionChip
        v-for="pair in together.pairs"
        :key="pair.field"
        data-test="logs-drilldown-together-pair"
        :dim-key="pair.field"
        :value="pair.value"
        class="max-w-96"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import PanelBar from "@/components/common/PanelBar.vue";
import type { DrillDownAction, DrillDownTogether } from "./types";
import { shareLabel } from "./drilldownFormat";

const props = defineProps<{
  together: DrillDownTogether;
}>();

const emit = defineEmits<{
  action: [action: DrillDownAction];
}>();

const { t } = useI18nTyped();

const shareText = computed(() =>
  t("drillDown.tooltipShares", {
    selection: shareLabel(t, props.together.selectionShare),
    baseline: shareLabel(t, props.together.baselineShare),
  }),
);

const includeAll = () =>
  emit("action", {
    type: "includeAll",
    pairs: props.together.pairs.map((pair) => ({ field: pair.field, raw: pair.raw })),
  });
</script>
