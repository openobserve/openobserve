<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<!-- State of the browser spans that arrive after the trace is on screen. -->
<template>
  <!-- One live region for both states, so a screen reader hears that the data is ready. -->
  <span class="inline-flex items-center" role="status">
    <OTag
      type="logsResultChip"
      value="neutral"
      :size="dense ? 'sm' : undefined"
      :clickable="waiting"
      class="max-sm:max-w-36"
      :class="{ 'py-1!': dense }"
      :data-test="
        waiting ? 'trace-details-browser-data-show' : 'trace-details-browser-data-loading'
      "
      @click="emit('show')"
    >
      <!-- Both labels share one cell, so the row around it never changes width between the states. -->
      <span
        class="inline-grid min-w-0 grid-cols-[minmax(0,auto)] items-center justify-items-center"
      >
        <span
          class="col-start-1 row-start-1 inline-flex max-w-full items-center gap-1.5"
          :class="{ invisible: waiting }"
        >
          <OSpinner size="xs" instant class="max-sm:hidden" aria-hidden="true" />
          <span class="truncate">{{ t("traces.traceDetails.loadingBrowserData") }}</span>
        </span>
        <span class="col-start-1 row-start-1 max-w-full truncate" :class="{ invisible: !waiting }">
          {{ t("traces.traceDetails.showBrowserData") }}
        </span>
      </span>
      <OTooltip v-if="waiting" :content="t('traces.traceDetails.showBrowserDataHint')" />
    </OTag>
  </span>
</template>

<script setup lang="ts">
import { useI18nTyped } from "@/types/i18n";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";

defineProps<{
  /** Browser spans are here but not shown yet. */
  waiting: boolean;
  /** Matches the page header's fixed-height subtitle row. */
  dense?: boolean;
}>();
const emit = defineEmits<{ show: [] }>();
const { t } = useI18nTyped();
</script>
