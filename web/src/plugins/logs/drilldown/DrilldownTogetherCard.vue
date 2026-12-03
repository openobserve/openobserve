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
    class="border-border-default bg-surface-base rounded-default flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border px-3 py-2"
  >
    <span
      class="text-text-heading flex shrink-0 items-center gap-1.5 text-xs font-semibold"
      data-test="logs-drilldown-together-share"
    >
      <OIcon name="link" size="sm" />
      {{ title }}
    </span>
    <div class="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
      <!-- One colour for every pair: they describe the same selected rows, not distinct dimensions. -->
      <template v-for="(pair, index) in together.pairs" :key="pair.field">
        <span v-if="index > 0" class="text-text-muted text-2xs shrink-0 font-medium">{{
          t("drillDown.togetherAnd")
        }}</span>
        <ODimensionChip
          data-test="logs-drilldown-together-pair"
          :dim-key="pair.field"
          :value="valueLabels?.[pair.field]?.[pair.raw ?? ''] ?? pair.value"
          variant="teal-soft"
          class="max-w-96"
        />
      </template>
    </div>
    <OButton
      variant="outline"
      size="chip"
      class="shrink-0"
      data-test="logs-drilldown-together-include-all"
      @click="includeAll"
    >
      {{ t("drillDown.includeAll") }}
    </OButton>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import type { DrillDownAction, DrillDownTogether } from "./types";
import { formatShare } from "./drilldownFormat";

const props = defineProps<{
  together: DrillDownTogether;
  /** Display names for raw values per field (e.g. span kind numbers); Include all keeps the raw value. */
  valueLabels?: Record<string, Record<string, string>>;
}>();

const emit = defineEmits<{
  action: [action: DrillDownAction];
}>();

const { t } = useI18nTyped();

// The title states the finding, so it needs no info icon.
const title = computed(() =>
  t("drillDown.togetherTitle", {
    selection: formatShare(props.together.selectionShare * 100),
    baseline: formatShare(props.together.baselineShare * 100),
  }),
);

const includeAll = () =>
  emit("action", {
    type: "includeAll",
    pairs: props.together.pairs.map((pair) => ({ field: pair.field, raw: pair.raw })),
  });
</script>
