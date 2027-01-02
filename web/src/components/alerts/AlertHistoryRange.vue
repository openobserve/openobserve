<!-- Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>. -->

<template>
  <div class="ms-auto flex items-center gap-2">
    <DateTime
      auto-apply
      :default-type="modelValue.relative ? 'relative' : 'absolute'"
      :default-relative-time="modelValue.relative ?? undefined"
      :default-absolute-time="
        modelValue.relative ? undefined : { startTime: modelValue.start, endTime: modelValue.end }
      "
      data-test="alerts-alerthistoryrange-date-picker"
      @on:date-change="onDateChange"
    />
    <ORefreshButton
      layout="inline"
      variant="outline"
      :last-run-at="lastUpdatedAt"
      :loading="loading"
      data-test="alerts-alertevaluationhistory-refresh"
      @click="emit('refresh')"
    />
    <OTableColumnToggle
      v-if="table"
      :columns="table.columns"
      :column-visibility="table.columnVisibility"
      :has-resized-columns="table.hasResizedColumns"
      @update:column-visibility="table.setColumnVisibility"
      @reset:column-sizes="table.resetColumnSizes"
    />
  </div>
</template>

<script setup lang="ts">
import DateTime from "@/components/DateTime.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTableColumnToggle from "@/lib/core/Table/sub-components/OTableColumnToggle.vue";
import type { HistoryRange, HistoryTableColumns } from "@/utils/alerts/historyRange";

defineProps<{
  modelValue: HistoryRange;
  loading: boolean;
  lastUpdatedAt: number | null;
  /** The table on screen; none while it loads. */
  table: HistoryTableColumns | null;
}>();
const emit = defineEmits<{ "update:modelValue": [range: HistoryRange]; refresh: [] }>();

const onDateChange = (value: {
  startTime: number;
  endTime: number;
  relativeTimePeriod: string | null;
  userChangedValue?: boolean;
}) => {
  // The picker replays its seed on mount, which is not a pick.
  if (value.userChangedValue === false) return;
  emit("update:modelValue", {
    relative: value.relativeTimePeriod,
    start: value.startTime,
    end: value.endTime,
  });
};
</script>
