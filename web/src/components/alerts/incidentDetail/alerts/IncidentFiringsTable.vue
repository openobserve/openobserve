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
  <div ref="root" data-test="alert-triggers-table">
    <OTable
      data-test="triggers-qtable"
      table-id="incidents-v8-firings"
      :data="sorted"
      :columns="columns"
      row-key="key"
      pagination="client"
      :page-size="pageSize"
      sticky-pagination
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
          {{ range ? t("alerts.incidents.v8.alerts.noneInRange") : t("alerts.noTriggersLoaded") }}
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
import { computed, nextTick, ref, useTemplateRef, watch } from "vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTableSortParams } from "@/lib/core/Table/OTable.types";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { seriesSwatch } from "@/lib/data/SegmentedBar/OSegmentedBar.types";
import { raw, useI18nTyped } from "@/types/i18n";
import type { FiringSelection } from "../types";
import { sortFirings, swatchSlot, type FiringRow, type FiringSort } from "./firingRows";

const props = defineProps<{
  rows: FiringRow[];
  /** Key of the row the details show. */
  selected: string | null;
  /** Key of the row the reader picked; without one the details follow the newest firing. */
  picked: string | null;
  /** The picked time range the rows are cut to. */
  range: FiringSelection | null;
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
const root = useTemplateRef<HTMLElement>("root");
const showSelected = async () => {
  page.value = Math.floor(Math.max(0, activeIndex.value) / pageSize.value) + 1;
  await nextTick();
  const row = root.value?.querySelector<HTMLElement>('[data-active-row="true"]');
  const box = row?.closest<HTMLElement>('[data-test="o2-table-scroll-container"]');
  if (!row || !box) return;
  const pager = root.value?.querySelector('[data-test="o2-table-pagination-bottom"]');
  const view = box.getBoundingClientRect();
  // The header and a stuck pager both lie over the rows.
  const top = view.top + (box.querySelector("thead")?.offsetHeight ?? 0);
  const bottom = Math.min(view.bottom, pager?.getBoundingClientRect().top ?? view.bottom);
  const at = row.getBoundingClientRect();
  if (at.top < top) box.scrollTop -= top - at.top;
  else if (at.bottom > bottom) box.scrollTop += at.bottom - bottom;
  // The page moves away from the timeline only for a picked row the table alone cannot bring into view.
  if (props.picked && row.getBoundingClientRect().bottom > bottom + 1)
    row.scrollIntoView?.({ block: "center" });
};
// Only the reader's own picks turn the page: a new firing must not pull them back to the first one.
watch([() => props.picked, () => props.range], showSelected, { immediate: true });

const onSort = ({ column, order }: OTableSortParams) => {
  sort.value = { column: column === "alert_name" ? column : "alert_fired_at", order };
  page.value = 1;
};
const onPageSize = (size: number) => {
  pageSize.value = size;
  showSelected();
};
</script>
