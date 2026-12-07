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
    :data="rows"
    :columns="columns"
    :row-actions="rowActions"
    row-key="id"
    :loading="loading"
    :forbidden="forbidden"
    :error="failed ? 'load-error' : null"
    pagination="none"
    sorting="none"
    :show-global-filter="false"
    horizontal-scroll
    :show-header="loading || rows.length > 0"
    data-test="secret-backends-table"
  >
    <template #empty>
      <OEmptyState
        size="hero"
        illustration="connect"
        :title="t('secrets.backends.emptyTitle')"
        :description="t('secrets.backends.emptyDesc')"
        data-test="secret-backends-empty-state"
      >
        <template #actions>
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
      <span
        class="text-text-heading font-mono text-sm"
        :data-test="`secret-backends-row-${row.name}`"
        >{{ row.name }}</span
      >
    </template>

    <template #cell-provider="{ row }">
      <span class="text-text-body">{{ providerProduct(row.provider) }}</span>
    </template>

    <template #cell-configuration="{ row }">
      <span :class="row.provider === 'gcp' ? 'text-text-muted' : 'text-text-secondary'">{{
        backendConfiguration(t, row)
      }}</span>
    </template>

    <template #cell-updated_at="{ row }">
      <OTimeCell
        :value="row.updated_at"
        unit="us"
        mode="absolute"
        format="MMM d, HH:mm"
        :tooltip-text="
          (time: string) => t('secrets.updatedBy', { time: raw(time), user: raw(row.updated_by) })
        "
      />
    </template>
  </OTable>
</template>

<script setup lang="ts">
import { computed, h } from "vue";

import EmptyStateActionCard from "@/lib/core/EmptyState/EmptyStateActionCard.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTableRowAction } from "@/lib/core/Table/OTable.types";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import { provideTableForbiddenState } from "@/lib/core/Table/tableForbiddenState";
import type { SecretBackend } from "@/services/secrets";
import { raw, useI18nTyped } from "@/types/i18n";
import { backendConfiguration, providerProduct } from "./secretStore";

const props = defineProps<{
  rows: SecretBackend[];
  loading: boolean;
  forbidden: boolean;
  failed: boolean;
  /** Ids whose Test is running, for the row spinner. */
  testing: string[];
}>();

const emit = defineEmits<{
  (_e: "add"): void;
  (_e: "test", _row: SecretBackend): void;
  (_e: "edit", _row: SecretBackend): void;
  (_e: "delete", _row: SecretBackend): void;
  (_e: "retry"): void;
}>();

const { t } = useI18nTyped();

provideTableForbiddenState({
  render: () =>
    h(OEmptyState, {
      size: "hero",
      preset: "no-access",
      description: t("secrets.backends.forbiddenDesc"),
      "data-test": "secret-backends-forbidden",
    }),
});

const columns = computed<OTableColumnDef<SecretBackend>[]>(() => [
  { id: "name", header: t("secrets.backends.colName"), accessorKey: "name", size: 208 },
  { id: "provider", header: t("secrets.backends.colProvider"), size: 192 },
  {
    id: "configuration",
    header: t("secrets.backends.colConfiguration"),
    meta: { autoWidth: true, fillRemaining: true },
  },
  {
    id: "updated_at",
    header: t("secrets.backends.colUpdated"),
    accessorKey: "updated_at",
    size: 128,
  },
  { id: "actions", header: raw(""), isAction: true, pinned: "right" },
]);

const rowActions = computed<OTableRowAction<SecretBackend>[]>(() => [
  {
    id: "test",
    label: t("common.test"),
    icon: "network-check",
    onSelect: (row) => emit("test", row),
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
