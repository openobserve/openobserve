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
    data-test="running-queries-summary-table"
    :data="rows"
    :columns="columns"
    row-key="row_id"
    :loading="loading"
    :forbidden="forbidden"
    :error="error"
    pagination="client"
    :page-size="50"
    :page-size-options="[20, 50, 100]"
    sorting="client"
    selection="multiple"
    :selected-ids="selectedIds"
    :show-global-filter="false"
    :default-columns="false"
    :enable-column-resize="true"
    :persist-columns="true"
    table-id="settings-query-management-users"
    :row-actions="rowActions"
    row-actions-more-data-test="running-queries-summary-row-more-actions"
    expansion="multiple"
    :expand-on-row-click="true"
    v-model:expanded-ids="expandedIds"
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
    <template #cell-waiting="{ row }">
      <span :class="row.waiting ? '' : 'text-text-muted'">{{ row.waiting }}</span>
    </template>
    <template #cell-sources="{ row }">
      <OTruncatedText>{{ sourceList(row.sources) }}</OTruncatedText>
    </template>
    <template #cell-longest="{ row }">
      <RunningDuration
        :seconds="row.oldest_started_at ? runningSeconds(row.oldest_started_at, now) : null"
      />
    </template>
    <template #expansion="{ row }: { row: UserQueryGroup }">
      <UserQueriesTable
        :rows="row.queries"
        :now="now"
        @open="$emit('open', $event)"
        @cancel="$emit('cancel:query', $event)"
      />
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
import { ref } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OUserCell from "@/lib/core/Table/cells/OUserCell.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import type { OTableColumnDef, OTableRowAction } from "@/lib/core/Table/OTable.types";
import { COL } from "@/lib/core/Table/OTable.types";
import type { ForbiddenState } from "@/utils/featureGate";
import RunningDuration from "./RunningDuration.vue";
import UserQueriesTable from "./UserQueriesTable.vue";
import {
  runningSeconds,
  type QuerySource,
  type RunningQueryRow,
  type UserQueryGroup,
} from "./queryRows";
import { useQuerySourceLabel } from "./useQuerySourceLabel";

defineProps<{
  rows: UserQueryGroup[];
  now: number;
  selectedIds: string[];
  loading?: boolean;
  forbidden?: ForbiddenState;
  error?: I18nText | null;
  filtered?: boolean;
}>();

const emit = defineEmits<{
  open: [row: RunningQueryRow];
  cancel: [row: UserQueryGroup];
  "cancel:query": [row: RunningQueryRow];
  "cancel:selected": [];
  "update:selectedIds": [ids: string[]];
  "clear:filters": [];
  retry: [];
}>();

const { t } = useI18nTyped();

const sourceLabel = useQuerySourceLabel();
const expandedIds = ref<string[]>([]);
const sourceList = (sources: QuerySource[]) => sources.map(sourceLabel).join(", ");

const columns: OTableColumnDef<UserQueryGroup>[] = [
  {
    id: "user_id",
    header: t("queries.user"),
    accessorKey: "user_id",
    size: COL.email,
    minSize: 160,
    sortable: true,
    resizable: true,
    meta: { align: "left", flex: true },
  },
  {
    id: "count",
    header: t("queries.queries"),
    accessorKey: "count",
    size: 110,
    sortable: true,
    hideable: true,
    meta: { align: "right" },
  },
  {
    id: "waiting",
    header: t("queries.waiting"),
    accessorKey: "waiting",
    size: 110,
    sortable: true,
    hideable: true,
    meta: { align: "right" },
  },
  {
    id: "sources",
    header: t("queries.sources"),
    accessorFn: (row) => row.sources.join(","),
    size: 220,
    hideable: true,
    meta: { align: "left" },
  },
  {
    id: "longest",
    header: t("queries.longestRunning"),
    // Same order as Running for in the query list: longest run first, users with only waiting queries last.
    accessorFn: (row) =>
      row.oldest_started_at ? -row.oldest_started_at : Number.NEGATIVE_INFINITY,
    size: 160,
    sortable: true,
    hideable: true,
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

const rowActions: OTableRowAction<UserQueryGroup>[] = [
  {
    id: "cancel",
    label: t("queries.cancelUserQueries"),
    icon: "cancel",
    tone: "destructive",
    onSelect: (row) => emit("cancel", row),
    dataTest: () => "cancelQuery-btn",
  },
];
</script>
