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
    data-test="running-queries-table"
    :data="rows"
    :columns="columns"
    row-key="row_key"
    :loading="loading"
    :forbidden="forbidden"
    :error="error"
    :selected-ids="selectedIds"
    selection="multiple"
    pagination="client"
    :page-size="50"
    :page-size-options="[20, 50, 100]"
    sorting="client"
    :default-columns="false"
    :enable-column-resize="true"
    :persist-columns="true"
    :column-visibility="defaultColumnVisibility"
    table-id="settings-query-management-queries"
    :show-global-filter="false"
    :row-actions="rowActions"
    row-actions-more-data-test="running-queries-row-more-actions"
    @row-click="(row: RunningQueryRow) => $emit('open', row)"
    @update:selected-ids="$emit('update:selectedIds', $event)"
    @retry="$emit('retry')"
  >
    <template #toolbar>
      <slot name="toolbar" />
    </template>
    <template #toolbar-trailing>
      <slot name="toolbar-trailing" />
    </template>
    <template #empty>
      <OEmptyState
        size="hero"
        preset="no-queries"
        :filtered="filtered"
        :hide-action="!filtered"
        @action="(id) => id === 'clear-filters' && $emit('clear:filters')"
      />
    </template>
    <template #cell-user_id="{ row }">
      <OUserCell :value="row.user_id" :empty-label="t('queries.noUser')" />
    </template>
    <template #cell-sql="{ row }">
      <OTruncatedText class="font-mono text-xs">{{ row.sql }}</OTruncatedText>
    </template>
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
    <template #cell-query_range="{ row }">
      <span class="tabular-nums">
        {{ shortDuration(row.query_range) }}
        <OTooltip :content="rangeTooltip(row)" />
      </span>
    </template>
    <template #cell-status="{ row }">
      <OTag type="queryStatus" :value="row.status" />
    </template>

    <template #selection-actions>
      <OButton
        data-test="qm-multiple-cancel-query-btn"
        variant="outline-destructive"
        size="sm"
        @click="$emit('cancel:selected')"
      >
        {{ t("queries.cancelQueries") }}
      </OButton>
    </template>
  </OTable>
</template>

<script setup lang="ts">
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OUserCell from "@/lib/core/Table/cells/OUserCell.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import type { OTableColumnDef, OTableRowAction } from "@/lib/core/Table/OTable.types";
import { COL } from "@/lib/core/Table/OTable.types";
import type { ForbiddenState } from "@/utils/featureGate";
import { useStore } from "vuex";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { durationFormatter } from "@/utils/formatters";
import RunningDuration from "./RunningDuration.vue";
import {
  queryWindow,
  queuedSeconds,
  runSeconds,
  shortDuration,
  type RunningQueryRow,
} from "./queryRows";
import { useQuerySourceLabel } from "./useQuerySourceLabel";

defineProps<{
  rows: RunningQueryRow[];
  now: number;
  selectedIds: string[];
  loading?: boolean;
  forbidden?: ForbiddenState;
  error?: I18nText | null;
  filtered?: boolean;
}>();

const emit = defineEmits<{
  open: [row: RunningQueryRow];
  cancel: [row: RunningQueryRow];
  "cancel:selected": [];
  "update:selectedIds": [ids: string[]];
  "clear:filters": [];
  retry: [];
}>();

const { t } = useI18nTyped();

const store = useStore();
const sourceLabel = useQuerySourceLabel();

const rangeTooltip = (row: RunningQueryRow) =>
  raw(
    [durationFormatter(row.query_range), queryWindow(row, store.state.timezone)]
      .filter(Boolean)
      .join(" · "),
  );

const defaultColumnVisibility = {
  sql: false,
  stream_type: false,
  trace_id: false,
  // Running for already tags the waiting queries, and processing is the norm.
  status: false,
};

const columns: OTableColumnDef<RunningQueryRow>[] = [
  {
    id: "user_id",
    header: t("queries.user"),
    accessorKey: "user_id",
    sortable: true,
    resizable: true,
    hideable: true,
    size: 170,
    minSize: 160,
    meta: { align: "left" },
  },
  {
    id: "org_id",
    header: t("queries.organization"),
    accessorKey: "org_id",
    sortable: true,
    resizable: true,
    hideable: true,
    size: 110,
    meta: { align: "left" },
  },
  {
    id: "sql",
    header: t("queries.query"),
    accessorKey: "sql",
    resizable: true,
    hideable: true,
    size: 360,
    minSize: 200,
    meta: { align: "left" },
  },
  {
    id: "source",
    header: t("queries.source"),
    accessorFn: (row) => sourceLabel(row.source),
    sortable: true,
    resizable: true,
    hideable: true,
    size: 120,
    minSize: 100,
    meta: { align: "left" },
  },
  {
    id: "source_detail",
    header: t("queries.querySource"),
    accessorKey: "source_detail",
    sortable: true,
    resizable: true,
    hideable: true,
    size: 150,
    minSize: 120,
    meta: { align: "left", flex: true },
  },
  {
    id: "queued",
    header: t("queries.queuedFor"),
    // Sort values are cached per fetch, so waiting queries rank above started ones by a clock-free key.
    accessorFn: (row) =>
      row.started_at ? row.started_at - row.created_at : Number.MAX_SAFE_INTEGER - row.created_at,
    sortable: true,
    resizable: true,
    hideable: true,
    size: 100,
    minSize: 90,
    meta: { align: "left" },
  },
  {
    id: "running_for",
    header: t("queries.runningFor"),
    // Longest run first when sorted descending; queries still waiting sort last.
    accessorFn: (row) => (row.started_at ? -row.started_at : Number.NEGATIVE_INFINITY),
    sortable: true,
    resizable: true,
    hideable: true,
    size: 110,
    minSize: 100,
    meta: { align: "left" },
  },
  {
    id: "query_range",
    header: t("queries.queryRange"),
    accessorKey: "query_range",
    sortable: true,
    resizable: true,
    hideable: true,
    size: 120,
    meta: { align: "left" },
  },
  {
    id: "status",
    header: t("queries.status"),
    accessorKey: "status",
    sortable: true,
    resizable: true,
    hideable: true,
    size: COL.status,
    minSize: 100,
    meta: { align: "left" },
  },
  {
    id: "stream_type",
    header: t("queries.streamType"),
    accessorKey: "stream_type",
    sortable: true,
    hideable: true,
    size: 120,
    meta: { align: "left" },
  },
  {
    id: "work_group",
    header: t("queries.workGroup"),
    accessorKey: "work_group",
    sortable: true,
    hideable: true,
    size: 120,
    meta: { align: "left" },
  },
  {
    id: "trace_id",
    header: t("queries.traceId"),
    accessorKey: "trace_id",
    hideable: true,
    size: 220,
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
    dataTest: () => "queryList-btn",
  },
  {
    id: "cancel",
    label: t("queries.cancelQueryAction"),
    icon: "cancel",
    tone: "destructive",
    onSelect: (row) => emit("cancel", row),
    dataTest: () => "cancelQuery-btn",
  },
];
</script>
