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
  <div class="card-container flex min-h-0 flex-1 flex-col overflow-hidden">
    <OTable
      :frame="false"
      data-test="telemetry-advisor-ignored-table"
      :data="shownRows"
      :columns="columns"
      row-key="id"
      :pagination="showRows ? 'client' : 'none'"
      :show-header="showRows"
      :page-size="20"
      :skeleton-rows="6"
      :page-size-options="[20, 50, 100]"
      :show-global-filter="false"
      persist-columns
      table-id="telemetry-advisor-ignored"
      :loading="ignoresQuery.isPending.value"
      :error="loadError"
      :row-actions="rowActions"
    >
      <template #toolbar>
        <div class="min-w-0 flex-1 max-md:min-w-40">
          <OSearchInput
            v-if="showRows"
            v-model="search"
            class="w-full"
            :placeholder="t('telemetryAdvisor.ignored.search')"
            clearable
            data-test="telemetry-advisor-ignored-search"
          />
        </div>
      </template>
      <template #toolbar-trailing>
        <ORefreshButton
          layout="inline"
          variant="outline"
          :last-run-at="updatedAt"
          :loading="ignoresQuery.isFetching.value"
          data-test="telemetry-advisor-ignored-refresh"
          @click="refresh"
        />
      </template>
      <template #cell-kind="{ row }">
        <OTag
          type="advisorFindingKind"
          :value="row.kind"
          :variant="row.kind === 'sensitive_field' ? 'amber-soft' : undefined"
        />
      </template>
      <template #cell-target="{ row }">
        <AdvisorTarget :finding="row" />
      </template>
      <template #cell-reason="{ row }">
        <span v-if="row.reason">{{ row.reason }}</span>
        <span v-else class="text-text-muted">{{ raw("—") }}</span>
      </template>
      <template #empty>
        <OEmptyState
          v-if="!ignoresQuery.isPending.value"
          size="hero"
          illustration="box"
          :title="filtered ? undefined : t('telemetryAdvisor.ignored.empty')"
          :description="filtered ? undefined : t('telemetryAdvisor.ignored.emptyStart')"
          :filtered="filtered"
          :action-label="t('telemetryAdvisor.applied.goToOverview')"
          action-id="advisor-overview"
          @action="onEmptyAction"
        />
      </template>
      <template #error="{ message }">
        <OEmptyState
          preset="load-error"
          size="hero"
          :description="raw(message)"
          @action="refresh"
        />
      </template>
    </OTable>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { useMutation, useQuery } from "@tanstack/vue-query";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatOrgTime } from "@/utils/formatters";
import { serverMessage, type IgnoreRecord } from "@/services/telemetry_advisor";
import { advisorIgnoresQuery, restoreFindingMutation } from "@/services/telemetry_advisor.queries";
import analytics from "@/services/product_analytics";
import AdvisorTarget from "./AdvisorTarget.vue";
import { advisorLocation } from "./advisorRoute";
import { useUpdatedAt } from "./useUpdatedAt";

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const ignoresQuery = useQuery(() =>
  Object.assign(advisorIgnoresQuery(orgId.value), { enabled: !!orgId.value }),
);
const restore = useMutation(() => restoreFindingMutation(orgId.value));
const rows = computed(() => ignoresQuery.data.value ?? []);
const updatedAt = useUpdatedAt(ignoresQuery.dataUpdatedAt);
const search = ref("");
const filtered = computed(() => !!search.value.trim() && rows.value.length > 0);
const shownRows = computed(() => {
  const needle = search.value.trim().toLowerCase();
  if (!needle) return rows.value;
  return rows.value.filter((row) =>
    [row.stream_name, row.field, row.reason, row.created_by].some((text) =>
      text?.toLowerCase().includes(needle),
    ),
  );
});
const showRows = computed(() => ignoresQuery.isPending.value || rows.value.length > 0);
const loadError = computed(() =>
  ignoresQuery.isError.value ? (serverMessage(ignoresQuery.error.value) ?? "") : null,
);

const columns = computed<OTableColumnDef<IgnoreRecord>[]>(() => [
  { id: "kind", header: t("telemetryAdvisor.columns.kind"), size: 150, hideable: true },
  { id: "target", header: t("telemetryAdvisor.columns.target"), size: 280 },
  { id: "reason", header: t("telemetryAdvisor.columns.reason"), size: 300, hideable: true },
  {
    id: "by",
    header: t("telemetryAdvisor.columns.ignoredBy"),
    accessorKey: "created_by",
    size: 200,
    hideable: true,
  },
  {
    id: "when",
    header: t("telemetryAdvisor.columns.ignoredAt"),
    accessorFn: (row) => formatOrgTime(row.created_at / 1000),
    size: 140,
    hideable: true,
  },
  { id: "actions", header: t("common.actions"), isAction: true },
]);

const rowActions = computed(() => [
  {
    id: "restore",
    label: t("telemetryAdvisor.actions.restore"),
    icon: "undo" as const,
    loading: (row: IgnoreRecord) => restore.isPending.value && restore.variables.value === row.id,
    onSelect: async (row: IgnoreRecord) => {
      try {
        await restore.mutateAsync(row.id);
        analytics.track("telemetry_advisor_finding_restored", { kind: row.kind });
        toast({ message: t("telemetryAdvisor.ignored.restored"), variant: "success" });
      } catch (error) {
        toast({
          message: t("telemetryAdvisor.ignored.restoreFailed", {
            message: raw(serverMessage(error) ?? ""),
          }),
          variant: "error",
        });
      }
    },
  },
]);

const onEmptyAction = () => {
  if (filtered.value) search.value = "";
  else void router.push(advisorLocation(orgId.value, { tab: "overview" }));
};
const refresh = () => void ignoresQuery.refetch();
</script>
