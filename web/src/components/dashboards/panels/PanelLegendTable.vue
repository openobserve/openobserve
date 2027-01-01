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
  <!-- horizontal-scroll: without it the values squeeze the name column to nothing. -->
  <OTable
    :data="rows"
    :columns="columns"
    row-key="name"
    compact
    :frame="false"
    :fill-height="false"
    :show-global-filter="false"
    :default-columns="false"
    :empty-floor="false"
    horizontal-scroll
    :virtual-scroll="rows.length > VIRTUAL_ROWS"
    :overscan="10"
    pagination="none"
    sorting="client"
    class="h-full w-full"
    :row-class="rowClass"
    data-test="dashboard-legend-table"
    @row-click="(row) => emit('toggle', row.name)"
    @row-mouseenter="(row) => emit('hover', row.name)"
    @row-mouseleave="() => emit('hover', null)"
  >
    <template #cell-label="{ row }">
      <span class="flex min-w-0 items-center gap-2">
        <span
          class="h-1 w-3 shrink-0 rounded-full"
          :style="{ backgroundColor: row.color }"
          aria-hidden="true"
        ></span>
        <span class="truncate" data-o2-cell-clip data-test="dashboard-legend-table-name">{{
          row.label
        }}</span>
      </span>
    </template>
  </OTable>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useI18nTyped } from "@/types/i18n";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import type { LegendTableKey, LegendTableRow } from "@/utils/dashboard/legendTable";

const props = defineProps<{
  rows: LegendTableRow[];
  valueKeys: LegendTableKey[];
  valueWidth: number;
  nameMinWidth: number;
  pinNames: boolean;
  /** Series switched off in the chart; their rows stay listed but dimmed. */
  hiddenNames: ReadonlySet<string>;
  activeName?: string | null;
}>();

const emit = defineEmits<{
  toggle: [name: string];
  hover: [name: string | null];
}>();

const VIRTUAL_ROWS = 50;
const { t } = useI18nTyped();

const columns = computed<OTableColumnDef<LegendTableRow>[]>(() => {
  const headers = {
    min: t("dashboard.tableFooterCalcMin"),
    max: t("dashboard.tableFooterCalcMax"),
    mean: t("dashboard.tableFooterCalcMean"),
    last: t("dashboard.tableFooterCalcLast"),
  };
  return [
    {
      id: "label",
      header: t("common.name"),
      accessorKey: "label",
      sortable: true,
      minSize: props.nameMinWidth,
      pinned: props.pinNames ? "left" : undefined,
      meta: { autoWidth: true, fillRemaining: true },
    },
    ...props.valueKeys.map((key) => ({
      id: key,
      header: headers[key],
      accessorKey: key,
      sortable: true,
      sortUndefined: "last" as const,
      size: props.valueWidth,
      meta: {
        align: "right",
        cellClass: "tabular-nums",
        format: (_value: unknown, row: LegendTableRow) => row.text[key],
      },
    })),
  ];
});

const rowClass = (row: LegendTableRow): string => {
  if (props.hiddenNames.has(row.name)) return "cursor-pointer opacity-50";
  return row.name === props.activeName ? "cursor-pointer font-semibold" : "cursor-pointer";
};
</script>
