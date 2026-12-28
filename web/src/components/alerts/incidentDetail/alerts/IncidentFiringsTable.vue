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
  <div data-test="alert-triggers-table">
    <OTable
      data-test="triggers-qtable"
      table-id="incidents-v8-firings"
      :data="sorted"
      :columns="columns"
      row-key="key"
      pagination="client"
      :page-size="pageSize"
      :page-size-options="[20, 50, 100, 250, 500]"
      :current-page="page"
      keep-page-on-data-change
      sorting="server"
      :sort-by="sort.column"
      :sort-order="sort.order"
      :sort-clearable="false"
      :default-columns="false"
      enable-column-resize
      persist-columns
      :show-global-filter="false"
      :fill-height="false"
      max-height="46rem"
      :empty-floor="false"
      :active-row-index="activeIndex"
      @row-click="(row: FiringRow) => $emit('select', row)"
      @row-mouseenter="(row: FiringRow) => $emit('hover', row)"
      @row-mouseleave="$emit('hover', null)"
      @sort-change="onSort"
      @update:current-page="page = $event"
      @update:page-size="onPageSize"
    >
      <template #empty>
        <div data-test="no-triggers-message" class="text-text-secondary py-8 text-center text-sm">
          {{
            filtered ? t("alerts.incidents.v8.alerts.noneInRange") : t("alerts.noTriggersLoaded")
          }}
        </div>
      </template>

      <template #cell-alert_name="{ row }">
        <span class="flex min-w-0 items-center gap-2">
          <span
            class="size-2 shrink-0 rounded-xs"
            :style="seriesSwatch(swatchSlot(row.series))"
            aria-hidden="true"
          />
          <OTruncatedText
            data-test="alert-name-text"
            class="text-text-body min-w-0 text-xs font-medium"
            >{{ row.alert_name }}</OTruncatedText
          >
        </span>
      </template>

      <template #cell-alert_fired_at="{ row }">
        <span data-test="fired-at-timestamp" class="text-xs tabular-nums">
          <OTimeCell
            :value="row.alert_fired_at"
            unit="us"
            mode="absolute"
            format="MMM d, HH:mm:ss"
            :timezone="zone"
          />
        </span>
      </template>
    </OTable>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTableSortParams } from "@/lib/core/Table/OTable.types";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { seriesSwatch } from "@/lib/data/SegmentedBar/OSegmentedBar.types";
import { raw, useI18nTyped } from "@/types/i18n";
import { sortFirings, swatchSlot, type FiringRow, type FiringSort } from "./firingRows";

const props = defineProps<{
  rows: FiringRow[];
  /** Key of the row the details show. */
  selected: string | null;
  /** A picked time range is applied, so an empty list means none fired in it. */
  filtered: boolean;
  zone: string;
}>();

defineEmits<{ select: [row: FiringRow]; hover: [row: FiringRow | null] }>();

const { t } = useI18nTyped();

const columns = computed<OTableColumnDef<FiringRow>[]>(() => [
  {
    id: "alert_name",
    header: t("alerts.incidents.alertName"),
    accessorKey: "alert_name",
    sortable: true,
    resizable: true,
    hideable: true,
    size: 260,
    minSize: 160,
    meta: { align: "left", flex: true },
  },
  {
    id: "alert_fired_at",
    header: t("alerts.incidents.v8.alerts.firedAtZone", { zone: raw(props.zone) }),
    accessorKey: "alert_fired_at",
    sortable: true,
    resizable: true,
    hideable: true,
    size: 200,
    minSize: 140,
    meta: { align: "left" },
  },
]);

const sort = ref<FiringSort>({ column: "alert_fired_at", order: "desc" });
const sorted = computed(() => sortFirings(props.rows, sort.value));
const activeIndex = computed(() => sorted.value.findIndex((row) => row.key === props.selected));

const page = ref(1);
const pageSize = ref(20);
const showSelected = () => {
  page.value = Math.floor(Math.max(0, activeIndex.value) / pageSize.value) + 1;
};
// A mark or a range can pick a row of another page.
watch([() => props.selected, () => props.rows.length], showSelected, { immediate: true });

const onSort = ({ column, order }: OTableSortParams) => {
  sort.value = { column: column === "alert_name" ? column : "alert_fired_at", order };
  page.value = 1;
};
const onPageSize = (size: number) => {
  pageSize.value = size;
  showSelected();
};
</script>
