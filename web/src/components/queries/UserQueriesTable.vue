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
  <OTable
    :frame="false"
    data-test="running-queries-user-queries-table"
    :data="rows"
    :columns="columns"
    row-key="row_key"
    pagination="none"
    :default-columns="false"
    :show-global-filter="false"
    :row-actions="rowActions"
    @row-click="(row: RunningQueryRow) => $emit('open', row)"
  >
    <template #cell-source="{ row }">{{ sourceLabel(row.source) }}</template>
    <template #cell-source_detail="{ row }">
      <OTruncatedText v-if="row.source_detail">{{ row.source_detail }}</OTruncatedText>
      <span v-else class="text-text-muted">—</span>
    </template>
    <template #cell-queued="{ row }">
      <RunningDuration :seconds="queuedSeconds(row, now)" />
    </template>
    <template #cell-running_for="{ row }">
      <OTag v-if="row.status === 'waiting'" type="queryStatus" value="waiting" />
      <RunningDuration v-else :seconds="runSeconds(row, now)" />
    </template>
  </OTable>
</template>

<script setup lang="ts">
import { raw, useI18nTyped } from "@/types/i18n";
import OTable from "@/lib/core/Table/OTable.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import type { OTableColumnDef, OTableRowAction } from "@/lib/core/Table/OTable.types";
import RunningDuration from "./RunningDuration.vue";
import { queuedSeconds, runSeconds, type RunningQueryRow } from "./queryRows";
import { useQuerySourceLabel } from "./useQuerySourceLabel";

defineProps<{
  rows: RunningQueryRow[];
  now: number;
}>();

const emit = defineEmits<{
  open: [row: RunningQueryRow];
  cancel: [row: RunningQueryRow];
}>();

const { t } = useI18nTyped();

const sourceLabel = useQuerySourceLabel();

const columns: OTableColumnDef<RunningQueryRow>[] = [
  {
    id: "org_id",
    header: t("queries.organization"),
    accessorKey: "org_id",
    size: 140,
    meta: { align: "left" },
  },
  {
    id: "source",
    header: t("queries.source"),
    accessorKey: "source",
    size: 140,
    meta: { align: "left" },
  },
  {
    id: "source_detail",
    header: t("queries.querySource"),
    accessorKey: "source_detail",
    size: 220,
    minSize: 140,
    meta: { align: "left", flex: true },
  },
  {
    id: "queued",
    header: t("queries.queuedFor"),
    accessorKey: "created_at",
    size: 120,
    meta: { align: "left" },
  },
  {
    id: "running_for",
    header: t("queries.runningFor"),
    accessorKey: "started_at",
    size: 130,
    meta: { align: "left" },
  },
  {
    id: "work_group",
    header: t("queries.workGroup"),
    accessorKey: "work_group",
    size: 120,
    meta: { align: "left" },
  },
  {
    id: "actions",
    header: raw(""),
    isAction: true,
    pinned: "right",
    size: 90,
  },
];

const rowActions: OTableRowAction<RunningQueryRow>[] = [
  {
    id: "details",
    label: t("queries.viewDetails"),
    icon: "visibility",
    onSelect: (row) => emit("open", row),
    dataTest: () => "running-queries-user-query-details-btn",
  },
  {
    id: "cancel",
    label: t("queries.cancelQueryAction"),
    icon: "cancel",
    tone: "destructive",
    onSelect: (row) => emit("cancel", row),
    dataTest: () => "running-queries-user-query-cancel-btn",
  },
];
</script>
