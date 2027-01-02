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

<!--
  Level history from the durable transitions table (alerts_2.md M-8).

  For a multi-alert this is per-group history; for a simple alert it is the
  rollup row's history, and the parent passes `show-group-column: false`
  because a Group column where every row names the same rollup would carry
  no information.

  Sourced from the durable `alert_state_transitions` table rather than the
  triggers stream, which is why a group's history survives the group itself:
  the reaper deletes a resolved group's state row after the grace period, but
  its transitions are retained, and they carry their own labels precisely so
  the history can still say which host it was about.

  A `—` in the Value column is information, not a gap: a group that stopped
  being returned has no reading to report, and printing 0 there would render
  a disappearance as a healthy measurement.
-->
<template>
  <div class="flex flex-col">
    <OContent
      v-if="groupFilter"
      class="flex items-center gap-2 py-2"
      data-test="alerts-alertgrouphistory-filter"
    >
      <span class="text-compact text-text-secondary">
        {{ t("alerts.groups.filteredBy") }}
      </span>
      <OTag
        variant="primary-soft"
        size="sm"
        :label="raw(groupFilter.group_labels || groupFilter.group_key)"
      />
      <OButton
        variant="ghost"
        size="sm"
        icon-left="close"
        data-test="alerts-alertgrouphistory-clear-filter"
        @click="emit('clear-filter')"
      >
        {{ t("alerts.groups.clearFilter") }}
      </OButton>
    </OContent>

    <OTable
      ref="tableRef"
      :class="stickyHeaderClass"
      :data="rows"
      :columns="columns"
      row-key="rowKey"
      :loading="loading"
      :frame="false"
      :page-size="25"
      :page-size-options="[25, 50, 100]"
      :show-global-filter="false"
      :column-visibility="columnVisibility"
      :persist-columns="true"
      table-id="alert-group-history"
      :enable-column-resize="true"
      :fill-height="false"
      data-test="alerts-alertgrouphistory-table"
    >
      <template v-if="capped" #footer-note>
        <span data-test="alerts-alertgrouphistory-capped">
          {{ t("alerts.groups.historyCapNote", { count: capCount }) }}
        </span>
      </template>

      <template #cell-at="{ row }">
        <OTimeCell :value="row.at" unit="us" mode="relative" :timezone="store.state.timezone" />
      </template>

      <template #cell-group="{ row }">
        <span class="text-compact text-text-heading font-mono">
          {{ row.group_labels || t("alerts.groups.rollupRow") }}
        </span>
      </template>

      <template #cell-change="{ row }">
        <div class="flex items-center gap-1">
          <OTag v-if="row.from_level" type="alertLevel" :value="row.from_level" size="sm" />
          <span v-else class="text-text-secondary">—</span>
          <span class="text-text-secondary">→</span>
          <OTag v-if="row.to_level" type="alertLevel" :value="row.to_level" size="sm" />
          <span v-else class="text-text-secondary">—</span>
        </div>
      </template>

      <template #cell-to_outcome="{ row }">
        <OTag type="alertState" :value="row.to_outcome" size="sm" />
      </template>

      <template #cell-value="{ row }">
        <span class="text-compact text-text-secondary font-mono">
          {{ row.rule_value ?? formatValue(row.value) }}
        </span>
      </template>

      <template #empty>
        <OEmptyState
          v-if="!loading"
          size="hero"
          :title="t('alerts.groups.noHistoryTitle')"
          :description="emptyDescription"
          data-test="alerts-alertgrouphistory-empty"
        />
      </template>
    </OTable>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";

import OButton from "@/lib/core/Button/OButton.vue";
import OContent from "@/lib/core/Content/OContent.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import type { AlertGroup, AlertGroupTransition } from "@/ts/interfaces/alert";
import useExternalColumnToggle from "@/composables/useExternalColumnToggle";
import usePageStickyTableHeader from "@/composables/usePageStickyTableHeader";
import { levelChangesEmptyText } from "@/utils/alerts/levelChanges";
import { TRANSITIONS_LIMIT } from "@/utils/alerts/historyRange";

type TransitionRow = AlertGroupTransition & { rowKey: string };

const props = withDefaults(
  defineProps<{
    transitions: AlertGroupTransition[];
    loading?: boolean;
    groupFilter?: AlertGroup | null;
    /** Off for simple alerts: every transition belongs to the rollup row, so
     *  a Group column would repeat the same non-answer on every line. */
    showGroupColumn?: boolean;
    /** The server returned a full page of the newest changes, so older ones are missing. */
    capped?: boolean;
  }>(),
  { loading: false, groupFilter: null, showGroupColumn: true, capped: false },
);

const emit = defineEmits<{
  "clear-filter": [];
}>();

const { t, locale } = useI18nTyped();
const store = useStore();
const tableRef = ref<{ hasResizedColumns: boolean; resetColumnSizes: () => void } | null>(null);
const stickyHeaderClass = usePageStickyTableHeader(tableRef);
const { columnVisibility, setColumnVisibility } = useExternalColumnToggle("alert-group-history");

const capCount = computed(() => raw(new Intl.NumberFormat(locale.value).format(TRANSITIONS_LIMIT)));

const emptyDescription = computed(() =>
  levelChangesEmptyText(t, locale.value, store.state.zoConfig?.alert_transitions_retention_days),
);

// The transitions table has no surrogate key, and (group_key, at) can repeat
// within the same microsecond in principle, so the index disambiguates.
const rows = computed<TransitionRow[]>(() =>
  props.transitions.map((tr, index) => ({
    ...tr,
    rowKey: `${tr.group_key}-${tr.at}-${index}`,
  })),
);

/** `—` for an absent reading — a vanished group observed nothing, and 0 would
 *  read as a real measurement. */
const formatValue = (value?: number | null) =>
  value === undefined || value === null ? "—" : String(Math.round(value * 100) / 100);

const columns = computed<OTableColumnDef[]>(() => [
  {
    id: "at",
    accessorKey: "at",
    header: t("alerts.groups.when"),
    cell: " ",
    size: 150,
    resizable: true,
    meta: { align: "left" },
  },
  ...(props.showGroupColumn
    ? [
        {
          id: "group",
          accessorKey: "group_labels",
          header: t("alerts.groups.group"),
          cell: " ",
          resizable: true,
          meta: { align: "left", flex: true },
        } as OTableColumnDef,
      ]
    : []),
  {
    id: "change",
    accessorKey: "to_level",
    header: t("alerts.groups.change"),
    cell: " ",
    size: 200,
    resizable: true,
    // Without the Group column something has to absorb the leftover width,
    // and the level change is the row's centrepiece.
    meta: props.showGroupColumn ? { align: "left" } : { align: "left", flex: true },
  },
  {
    id: "to_outcome",
    accessorKey: "to_outcome",
    header: t("alerts.groups.outcome"),
    cell: " ",
    size: 140,
    resizable: true,
    hideable: true,
    meta: { align: "left" },
  },
  {
    id: "value",
    accessorKey: "value",
    header: t("alerts.groups.value"),
    cell: " ",
    size: 140,
    resizable: true,
    meta: { align: "left" },
  },
]);

// The page draws the column selector, beside the range both history views share.
defineExpose({
  columns,
  columnVisibility,
  setColumnVisibility,
  hasResizedColumns: computed(() => tableRef.value?.hasResizedColumns ?? false),
  resetColumnSizes: () => tableRef.value?.resetColumnSizes(),
});
</script>
