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
    :data="visibleRows"
    :columns="columns"
    :row-actions="rowActions"
    row-key="id"
    :loading="loading"
    :forbidden="forbidden"
    :error="failed ? 'load-error' : null"
    pagination="client"
    :page-size-options="[10, 20, 50, 100]"
    sorting="client"
    :default-columns="false"
    :enable-column-resize="true"
    :persist-columns="true"
    :column-visibility="{ used_by: false }"
    table-id="settings-secrets"
    :show-global-filter="false"
    horizontal-scroll
    :show-header="loading || rows.length > 0"
    data-test="secrets-table"
  >
    <template #toolbar>
      <OSearchInput
        v-model="search"
        class="flex-1"
        :placeholder="t('secrets.search')"
        data-test="secrets-search"
      />
    </template>
    <template #toolbar-trailing>
      <ORefreshButton
        layout="inline"
        variant="outline"
        :last-run-at="lastRunAt"
        :loading="fetching"
        data-test="secrets-refresh-btn"
        @click="emit('refresh')"
      />
      <slot name="toolbar-actions" />
    </template>

    <template #empty>
      <OEmptyState
        size="hero"
        illustration="lock"
        :filtered="!!search"
        :title="search ? undefined : t('secrets.emptyTitle')"
        :description="search ? undefined : t('secrets.emptyDesc')"
        data-test="secrets-empty-state"
        @action="(id?: string) => id === 'clear-filters' && (search = '')"
      >
        <template v-if="!search" #actions>
          <EmptyStateActionCard
            icon="key"
            :label="t('secrets.addSecret')"
            :sublabel="t('secrets.emptyActionDesc')"
            data-test="secrets-empty-add"
            @click="emit('add')"
          />
        </template>
      </OEmptyState>
    </template>

    <template #error>
      <OEmptyState
        size="hero"
        preset="load-error"
        :actions="[]"
        :action-label="t('common.retry')"
        action-icon="refresh"
        action-id="retry"
        data-test="secrets-load-error"
        @action="emit('retry')"
      />
    </template>

    <template #cell-name="{ row }">
      <ONameLinkCell :to="() => emit('edit', row)" :data-test="`secrets-row-${row.name}`">{{
        row.name
      }}</ONameLinkCell>
    </template>

    <template #cell-description="{ row }">
      <span :class="row.description ? 'text-text-body' : 'text-text-muted'">{{
        row.description || "—"
      }}</span>
    </template>

    <template #cell-source="{ row }">
      <OTag
        variant="default-soft"
        :icon="row.source === 'local' ? 'lock' : 'cloud'"
        :label="sourceLabel(t, row, backends)"
        :data-test="`secrets-row-${row.name}-source`"
      />
    </template>

    <template #cell-hosts="{ row }">
      <div class="flex min-w-0 items-center gap-1.5">
        <span class="text-text-body min-w-0 truncate font-mono text-sm">{{
          row.allowed_hosts[0] ?? "—"
        }}</span>
        <OTooltip v-if="row.allowed_hosts.length > 1" :content="raw(row.allowed_hosts.join(', '))">
          <span
            class="text-text-secondary shrink-0 text-xs"
            :data-test="`secrets-row-${row.name}-more-hosts`"
            >{{ t("secrets.moreHosts", { count: row.allowed_hosts.length - 1 }) }}</span
          >
        </OTooltip>
      </div>
    </template>

    <template #cell-used_by="{ row }">
      <span :class="usedByCount(row) ? 'text-text-body' : 'text-text-muted'" class="tabular-nums">{{
        usedByCount(row) || "—"
      }}</span>
    </template>

    <template #cell-updated_at="{ row }">
      <OTimeCell
        :value="row.updated_at"
        unit="us"
        mode="absolute"
        format="MMM d, HH:mm"
        :timezone="store.state.timezone"
        :tooltip-text="
          (time: string) => t('secrets.updatedBy', { time: raw(time), user: raw(row.updated_by) })
        "
      />
    </template>
  </OTable>
</template>

<script setup lang="ts">
import { computed, h, ref } from "vue";
import { useStore } from "vuex";

import OTag from "@/lib/core/Badge/OTag.vue";
import EmptyStateActionCard from "@/lib/core/EmptyState/EmptyStateActionCard.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTableRowAction } from "@/lib/core/Table/OTable.types";
import ONameLinkCell from "@/lib/core/Table/cells/ONameLinkCell.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import { provideTableForbiddenState } from "@/lib/core/Table/tableForbiddenState";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { SecretBackend, SecretItem } from "@/services/secrets";
import { raw, useI18nTyped } from "@/types/i18n";
import { matchesSearch, sourceLabel, usedByCount } from "./secretStore";

const props = defineProps<{
  rows: SecretItem[];
  loading: boolean;
  forbidden: boolean;
  failed: boolean;
  /** Null when the backends list was refused; pointer rows then read "Cloud secret". */
  backends: SecretBackend[] | null;
  fetching: boolean;
  /** Epoch ms of the last successful read, for the refresh button's age label. */
  lastRunAt: number;
}>();

const emit = defineEmits<{
  (_e: "add"): void;
  (_e: "edit", _row: SecretItem): void;
  (_e: "delete", _row: SecretItem): void;
  (_e: "retry"): void;
  (_e: "refresh"): void;
}>();

const { t } = useI18nTyped();
const store = useStore();
const search = ref("");

provideTableForbiddenState({
  render: () =>
    h(OEmptyState, { size: "hero", preset: "no-access", "data-test": "secrets-forbidden" }),
});

const visibleRows = computed(() =>
  props.rows.filter((r) =>
    matchesSearch(search.value, [
      r.name,
      r.description,
      String(sourceLabel(t, r, props.backends)),
      ...r.allowed_hosts,
    ]),
  ),
);

// "Used by" stays hidden until a module consumes the store; the toggle can still show it.
const columns = computed<OTableColumnDef<SecretItem>[]>(() => [
  {
    id: "name",
    header: t("secrets.colName"),
    accessorKey: "name",
    sortable: true,
    resizable: true,
    size: 180,
  },
  {
    id: "description",
    header: t("secrets.colDescription"),
    accessorKey: "description",
    sortable: true,
    resizable: true,
    hideable: true,
    meta: { autoWidth: true, fillRemaining: true },
  },
  {
    id: "source",
    header: t("secrets.colSource"),
    accessorKey: "source",
    sortable: true,
    resizable: true,
    hideable: true,
    size: 150,
  },
  {
    id: "hosts",
    header: t("secrets.colAllowedHosts"),
    resizable: true,
    hideable: true,
    size: 200,
    meta: { cellOverflowTooltip: false },
  },
  {
    id: "used_by",
    header: t("secrets.colUsedBy"),
    hideable: true,
    size: 72,
    meta: { align: "right" },
  },
  {
    id: "updated_at",
    header: t("secrets.colUpdated"),
    accessorKey: "updated_at",
    sortable: true,
    resizable: true,
    hideable: true,
    size: 130,
  },
  { id: "actions", header: t("common.actions"), isAction: true, pinned: "right" },
]);

const rowActions = computed<OTableRowAction<SecretItem>[]>(() => [
  {
    id: "edit",
    label: t("common.edit"),
    icon: "edit",
    onSelect: (row) => emit("edit", row),
    dataTest: (row) => `secrets-row-${row.name}-edit`,
  },
  {
    id: "delete",
    label: t("common.delete"),
    icon: "delete",
    onSelect: (row) => emit("delete", row),
    dataTest: (row) => `secrets-row-${row.name}-delete`,
  },
]);
</script>
