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
    data-test="secrets-table"
  >
    <template #empty>
      <OEmptyState
        size="hero"
        illustration="lock"
        :title="t('secrets.emptyTitle')"
        :description="t('secrets.emptyDesc')"
        data-test="secrets-empty-state"
      >
        <template #actions>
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
      <span class="text-text-heading font-mono text-sm" :data-test="`secrets-row-${row.name}`">{{
        row.name
      }}</span>
    </template>

    <template #cell-description="{ row }">
      <span :class="row.description ? 'text-text-body' : 'text-text-muted'">{{
        row.description || "—"
      }}</span>
    </template>

    <template #cell-source="{ row }">
      <OTag
        size="xs"
        variant="default-soft"
        :icon="row.source === 'local' ? 'lock' : 'cloud'"
        :label="sourceLabel(t, row, backends)"
        :data-test="`secrets-row-${row.name}-source`"
      />
    </template>

    <template #cell-hosts="{ row }">
      <div class="flex min-w-0 items-center gap-1">
        <OTag
          v-for="host in shownHosts(row)"
          :key="host"
          size="xs"
          variant="default-soft"
          class="font-mono"
          :label="raw(host)"
        />
        <OTooltip
          v-if="row.allowed_hosts.length > shownHosts(row).length"
          :content="raw(row.allowed_hosts.join(', '))"
        >
          <span
            class="text-text-secondary text-xs"
            :data-test="`secrets-row-${row.name}-more-hosts`"
            >{{
              t("secrets.moreHosts", { count: row.allowed_hosts.length - shownHosts(row).length })
            }}</span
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
        :tooltip-text="
          (time: string) => t('secrets.updatedBy', { time: raw(time), user: raw(row.updated_by) })
        "
      />
    </template>
  </OTable>
</template>

<script setup lang="ts">
import { computed, h } from "vue";

import OTag from "@/lib/core/Badge/OTag.vue";
import EmptyStateActionCard from "@/lib/core/EmptyState/EmptyStateActionCard.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTableRowAction } from "@/lib/core/Table/OTable.types";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import { provideTableForbiddenState } from "@/lib/core/Table/tableForbiddenState";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { SecretBackend, SecretItem } from "@/services/secrets";
import { raw, useI18nTyped } from "@/types/i18n";
import { sourceLabel, usedByCount } from "./secretStore";

defineProps<{
  rows: SecretItem[];
  loading: boolean;
  forbidden: boolean;
  failed: boolean;
  /** Null when the backends list was refused; pointer rows then read "Cloud secret". */
  backends: SecretBackend[] | null;
}>();

const emit = defineEmits<{
  (_e: "add"): void;
  (_e: "edit", _row: SecretItem): void;
  (_e: "delete", _row: SecretItem): void;
  (_e: "retry"): void;
}>();

const { t } = useI18nTyped();

provideTableForbiddenState({
  render: () =>
    h(OEmptyState, { size: "hero", preset: "no-access", "data-test": "secrets-forbidden" }),
});

// Two chips fit the column unless the first two hosts are long; the rest go in the tooltip.
const shownHosts = (row: SecretItem) => {
  const first = row.allowed_hosts.slice(0, 2);
  return first.join("").length > 24 ? first.slice(0, 1) : first;
};

const columns = computed<OTableColumnDef<SecretItem>[]>(() => [
  { id: "name", header: t("secrets.colName"), accessorKey: "name", size: 200 },
  {
    id: "description",
    header: t("secrets.colDescription"),
    accessorKey: "description",
    meta: { autoWidth: true, fillRemaining: true },
  },
  { id: "source", header: t("secrets.colSource"), size: 160 },
  {
    id: "hosts",
    header: t("secrets.colAllowedHosts"),
    size: 220,
    meta: { cellOverflowTooltip: false },
  },
  { id: "used_by", header: t("secrets.colUsedBy"), size: 72, meta: { align: "right" } },
  { id: "updated_at", header: t("secrets.colUpdated"), accessorKey: "updated_at", size: 120 },
  { id: "actions", header: raw(""), isAction: true, pinned: "right" },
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
