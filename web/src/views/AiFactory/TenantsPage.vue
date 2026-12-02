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

<!--
  Tenants: unit economics per tenant. When rate cards or SLAs are not
  configured the page says what is missing and links to Settings; money that
  cannot be measured is never estimated.
-->
<template>
  <AiFactoryPageChrome
    title-data-test="ai-factory-tenants-title"
    :range="range"
    :loading="tenantsQuery.isFetching.value"
    :freshness="data?.freshness"
    :tenant="tenant"
    @date-change="setRange"
    @refresh="onRefresh"
  >
    <div class="flex flex-col gap-4 pb-6" data-test="ai-factory-tenants">
      <OInlineNotice
        v-if="tenantsQuery.error.value"
        variant="error"
        :text="t('aiFactory.common.loadFailed')"
        :action-label="t('aiFactory.common.retry')"
        @action="onRefresh"
      />
      <AiFactoryMissing :missing="data?.missing" />

      <OTable
        :data="rows"
        :columns="columns"
        row-key="id"
        pagination="none"
        :loading="tenantsQuery.isPending.value"
        :show-global-filter="false"
        :empty-message="t('aiFactory.empty.noTenants')"
        data-test="ai-factory-tenants-table"
        @row-click="(row: TenantRow) => patchQuery({ tenant_id: row.id })"
      >
        <template #cell-tenant="{ row }">
          <div class="flex flex-col">
            <span class="text-text-heading">{{ row.display_name }}</span>
            <span class="text-text-secondary text-xs">{{ row.id }}</span>
          </div>
        </template>
        <template #cell-gpus="{ row }">{{ formatCount(row.gpu_count) }}</template>
        <template #cell-utilisation="{ row }">{{ formatPct(row.utilisation_pct) }}</template>
        <template #cell-energy="{ row }">{{ formatMwh(row.energy_mwh) }}</template>
        <template #cell-trainingTokens="{ row }">{{ formatTokens(row.training_tokens) }}</template>
        <template #cell-generatedTokens="{ row }">{{
          formatTokens(row.generated_tokens)
        }}</template>
        <template #cell-cost="{ row }">
          <div v-if="row.energy_cost_per_1m_tokens" class="flex flex-col text-xs">
            <span
              >{{ t("aiFactory.tenants.costTraining") }}
              {{
                formatCostPer1m(
                  row.energy_cost_per_1m_tokens.training,
                  row.energy_cost_per_1m_tokens.currency,
                )
              }}</span
            >
            <span
              >{{ t("aiFactory.tenants.costGenerated") }}
              {{
                formatCostPer1m(
                  row.energy_cost_per_1m_tokens.generated,
                  row.energy_cost_per_1m_tokens.currency,
                )
              }}</span
            >
          </div>
          <span v-else>{{ NOT_MEASURED }}</span>
        </template>
        <template #cell-attainment="{ row }">
          <span>{{ formatPct(row.sla?.attainment_pct) }}</span>
          <span
            v-if="row.sla?.partial_period"
            class="text-text-secondary ms-1 text-xs"
            data-test="ai-factory-sla-partial"
            >{{ t("aiFactory.tenants.partialPeriod") }}</span
          >
        </template>
        <template #cell-exposure="{ row }">
          <span>{{ formatMoney(row.sla?.exposure) }}</span>
          <span v-if="row.sla?.exposure" class="text-text-secondary ms-1 text-xs">{{
            t("aiFactory.tenants.exposureProjection")
          }}</span>
        </template>
        <template #cell-revenue="{ row }">{{ formatMoney(row.revenue) }}</template>
        <template #cell-incidents="{ row }">{{ formatCount(row.open_incidents) }}</template>
      </OTable>
    </div>

    <AiFactoryTenantDrawer
      v-if="selected"
      :org-id="orgId"
      :params="params"
      :id="selected"
      @close="patchQuery({ tenant_id: undefined })"
    />
  </AiFactoryPageChrome>
</template>

<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { computed } from "vue";
import { useRoute } from "vue-router";

import AiFactoryMissing from "@/components/aiFactory/AiFactoryMissing.vue";
import AiFactoryPageChrome from "@/components/aiFactory/AiFactoryPageChrome.vue";
import AiFactoryTenantDrawer from "@/components/aiFactory/AiFactoryTenantDrawer.vue";
import { useAiFactoryScope } from "@/composables/aiFactory/useAiFactoryScope";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import type { TenantRow } from "@/services/ai_factory";
import { aiFactoryTenantsQuery } from "@/services/ai_factory.queries";
import { useI18nTyped } from "@/types/i18n";
import {
  formatCostPer1m,
  formatCount,
  formatMoney,
  formatMwh,
  formatPct,
  formatTokens,
  NOT_MEASURED,
} from "@/utils/aiFactory/format";

defineOptions({ name: "AiFactoryTenantsPage" });

const { t } = useI18nTyped();
const route = useRoute();
const { orgId, range, tenant, params, refresh, setRange, patchQuery } = useAiFactoryScope();

const tenantsQuery = useQuery(() => ({
  ...aiFactoryTenantsQuery(orgId.value, params.value),
  enabled: !!orgId.value,
}));
const data = computed(() => tenantsQuery.data.value);
const rows = computed(() => data.value?.tenants ?? []);

// `tenant` is the scope filter, so the open detail uses its own key.
const selected = computed(() =>
  typeof route.query.tenant_id === "string" && route.query.tenant_id
    ? route.query.tenant_id
    : undefined,
);

const onRefresh = () => {
  refresh();
  void tenantsQuery.refetch();
};

const columns = computed<OTableColumnDef<TenantRow>[]>(() => [
  { id: "tenant", header: t("aiFactory.tenants.columns.tenant"), accessorKey: "display_name" },
  {
    id: "gpus",
    header: t("aiFactory.tenants.columns.gpus"),
    accessorKey: "gpu_count",
    meta: { align: "right" },
  },
  {
    id: "utilisation",
    header: t("aiFactory.tenants.columns.utilisation"),
    accessorKey: "utilisation_pct",
    meta: { align: "right" },
  },
  {
    id: "energy",
    header: t("aiFactory.tenants.columns.energy"),
    accessorKey: "energy_mwh",
    meta: { align: "right" },
  },
  {
    id: "trainingTokens",
    header: t("aiFactory.tenants.columns.trainingTokens"),
    accessorKey: "training_tokens",
    meta: { align: "right" },
  },
  {
    id: "generatedTokens",
    header: t("aiFactory.tenants.columns.generatedTokens"),
    accessorKey: "generated_tokens",
    meta: { align: "right" },
  },
  {
    id: "cost",
    header: t("aiFactory.tenants.columns.cost"),
    accessorKey: "energy_cost_per_1m_tokens",
    size: 220,
  },
  {
    id: "attainment",
    header: t("aiFactory.tenants.columns.attainment"),
    accessorKey: "sla",
    meta: { align: "right" },
  },
  {
    id: "exposure",
    header: t("aiFactory.tenants.columns.exposure"),
    accessorKey: "sla",
    meta: { align: "right" },
  },
  {
    id: "revenue",
    header: t("aiFactory.tenants.columns.revenue"),
    accessorKey: "revenue",
    meta: { align: "right" },
  },
  {
    id: "incidents",
    header: t("aiFactory.tenants.columns.incidents"),
    accessorKey: "open_incidents",
    meta: { align: "right" },
  },
]);
</script>
