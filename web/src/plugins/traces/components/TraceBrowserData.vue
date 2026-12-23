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
      v-if="waiting"
      type="logsResultChip"
      value="neutral"
      :size="dense ? 'sm' : undefined"
      clickable
      :class="{ 'py-1!': dense }"
      data-test="trace-details-browser-data-show"
      @click="emit('show')"
    >
      {{ t("traces.traceDetails.showBrowserData") }}
      <OTooltip :content="t('traces.traceDetails.showBrowserDataHint')" />
    </OTag>
    <span
      v-else
      class="text-text-secondary inline-flex items-center gap-1.5 text-xs whitespace-nowrap"
      data-test="trace-details-browser-data-loading"
    >
      <OSpinner size="xs" instant />
      {{ t("traces.traceDetails.loadingBrowserData") }}
    </span>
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
