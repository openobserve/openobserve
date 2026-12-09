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
    table-id="settings-secret-backends"
    :show-global-filter="false"
    horizontal-scroll
    :show-header="loading || rows.length > 0"
    data-test="secret-backends-table"
  >
    <template #toolbar>
      <OSearchInput
        v-model="search"
        class="flex-1"
        :placeholder="t('secrets.backends.search')"
        data-test="secret-backends-search"
      />
    </template>
    <template #toolbar-trailing>
      <ORefreshButton
        layout="inline"
        variant="outline"
        :last-run-at="lastRunAt"
        :loading="fetching"
        data-test="secret-backends-refresh-btn"
        @click="emit('refresh')"
      />
      <slot name="toolbar-actions" />
    </template>
    <template #empty>
      <OEmptyState
        size="hero"
        illustration="connect"
        :filtered="!!search"
        :title="search ? undefined : t('secrets.backends.emptyTitle')"
        :description="search ? undefined : t('secrets.backends.emptyDesc')"
        data-test="secret-backends-empty-state"
        @action="(id?: string) => id === 'clear-filters' && (search = '')"
      >
        <template v-if="!search" #actions>
          <EmptyStateActionCard
            icon="cloud"
            :label="t('secrets.addBackend')"
            :sublabel="
              t('secrets.backends.emptyActionDesc', {
                first: providerProduct('aws'),
                second: providerProduct('gcp'),
                third: providerProduct('azure'),
              })
            "
            data-test="secret-backends-empty-add"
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
        data-test="secret-backends-load-error"
        @action="emit('retry')"
      />
    </template>

    <template #cell-name="{ row }">
      <ONameLinkCell :to="() => emit('edit', row)" :data-test="`secret-backends-row-${row.name}`">{{
        row.name
      }}</ONameLinkCell>
    </template>

    <template #cell-provider="{ row }">
      <span class="text-text-body">{{ providerProduct(row.provider) }}</span>
    </template>

    <template #cell-configuration="{ row }">
      <OBadge
        v-if="!roleAttached(row)"
        variant="warning-soft"
        :data-test="`secret-backends-row-${row.name}-role-not-attached`"
        >{{ backendConfiguration(t, row) }}</OBadge
      >
      <span v-else :class="row.provider === 'gcp' ? 'text-text-muted' : 'text-text-secondary'">{{
        backendConfiguration(t, row)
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

import OBadge from "@/lib/core/Badge/OBadge.vue";
import EmptyStateActionCard from "@/lib/core/EmptyState/EmptyStateActionCard.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTableRowAction } from "@/lib/core/Table/OTable.types";
import ONameLinkCell from "@/lib/core/Table/cells/ONameLinkCell.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import { provideTableForbiddenState } from "@/lib/core/Table/tableForbiddenState";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import type { SecretBackend } from "@/services/secrets";
import { raw, useI18nTyped } from "@/types/i18n";
import { backendConfiguration, matchesSearch, providerProduct, roleAttached } from "./secretStore";

const props = defineProps<{
  rows: SecretBackend[];
  loading: boolean;
  forbidden: boolean;
  failed: boolean;
  /** Ids whose Test is running, for the row spinner. */
  testing: string[];
  fetching: boolean;
  /** Epoch ms of the last successful read, for the refresh button's age label. */
  lastRunAt: number;
}>();

const emit = defineEmits<{
  (_e: "add"): void;
  (_e: "test", _row: SecretBackend): void;
  (_e: "edit", _row: SecretBackend): void;
  (_e: "delete", _row: SecretBackend): void;
  (_e: "retry"): void;
  (_e: "refresh"): void;
}>();

const { t } = useI18nTyped();
const store = useStore();
const search = ref("");

provideTableForbiddenState({
  render: () =>
    h(OEmptyState, {
      size: "hero",
      preset: "no-access",
      description: t("secrets.backends.forbiddenDesc"),
      "data-test": "secret-backends-forbidden",
    }),
});

const visibleRows = computed(() =>
  props.rows.filter((r) =>
    matchesSearch(search.value, [
      r.name,
      String(providerProduct(r.provider)),
      String(backendConfiguration(t, r)),
    ]),
  ),
);

const columns = computed<OTableColumnDef<SecretBackend>[]>(() => [
  {
    id: "name",
    header: t("secrets.backends.colName"),
    accessorKey: "name",
    sortable: true,
    resizable: true,
    size: 208,
  },
  {
    id: "provider",
    header: t("secrets.backends.colProvider"),
    accessorKey: "provider",
    sortable: true,
    resizable: true,
    hideable: true,
    size: 192,
  },
  {
    id: "configuration",
    header: t("secrets.backends.colConfiguration"),
    resizable: true,
    hideable: true,
    meta: { autoWidth: true, fillRemaining: true },
  },
  {
    id: "updated_at",
    header: t("secrets.backends.colUpdated"),
    accessorKey: "updated_at",
    sortable: true,
    resizable: true,
    hideable: true,
    size: 140,
  },
  { id: "actions", header: t("common.actions"), isAction: true, pinned: "right" },
]);

const rowActions = computed<OTableRowAction<SecretBackend>[]>(() => [
  {
    id: "test",
    label: t("common.test"),
    icon: "network-check",
    onSelect: (row) => emit("test", row),
    disabled: (row) => !roleAttached(row) && t("secrets.backends.testNeedsRole"),
    loading: (row) => props.testing.includes(row.id),
    dataTest: (row) => `secret-backends-row-${row.name}-test`,
  },
  {
    id: "edit",
    label: t("common.edit"),
    icon: "edit",
    onSelect: (row) => emit("edit", row),
    dataTest: (row) => `secret-backends-row-${row.name}-edit`,
  },
  {
    id: "delete",
    label: t("common.delete"),
    icon: "delete",
    onSelect: (row) => emit("delete", row),
    dataTest: (row) => `secret-backends-row-${row.name}-delete`,
  },
]);
</script>
