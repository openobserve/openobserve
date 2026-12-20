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
  Workloads: training and inference jobs with the Job Efficiency diagnoses the
  server computed. The diagnosis evidence shows on hover; a workload opens a
  detail drawer with where its GPU time went. Kind and selection are in the URL.
-->
<template>
  <AiFactoryPageChrome
    title-data-test="ai-factory-workloads-title"
    :range="range"
    :loading="workloadsQuery.isFetching.value"
    :freshness="data?.freshness"
    :tenant="tenant"
    @date-change="setRange"
    @refresh="onRefresh"
  >
    <div class="flex flex-col gap-4 pb-6" data-test="ai-factory-workloads">
      <OTabs
        :model-value="kind"
        align="left"
        data-test="ai-factory-workload-kinds"
        @change="setKind"
      >
        <OTab name="training" data-test="ai-factory-kind-training">{{
          t("aiFactory.workloads.training")
        }}</OTab>
        <OTab name="inference" data-test="ai-factory-kind-inference">{{
          t("aiFactory.workloads.inference")
        }}</OTab>
      </OTabs>

      <OInlineNotice
        v-if="workloadsQuery.error.value"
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
        :loading="workloadsQuery.isPending.value"
        :show-global-filter="false"
        :empty-message="t('aiFactory.empty.noWorkloads')"
        data-test="ai-factory-workloads-table"
        @row-click="(row: WorkloadRow) => patchQuery({ workload: row.id })"
      >
        <template #cell-workload="{ row }">
          <div class="flex flex-col">
            <span class="text-text-heading">{{ row.hpc_job ?? row.id }}</span>
            <span class="text-text-secondary text-xs">{{ row.cluster ?? NOT_MEASURED }}</span>
          </div>
        </template>
        <template #cell-tenant="{ row }">{{ row.tenant ?? NOT_MEASURED }}</template>
        <template #cell-gpus="{ row }">{{ formatCount(row.gpu_count) }}</template>
        <template #cell-gpuHours="{ row }">{{ formatGpuHours(row.gpu_hours) }}</template>
        <template #cell-energy="{ row }">{{ formatMwh(row.energy_mwh) }}</template>
        <template #cell-tokens="{ row }">{{ formatTokens(row.tokens) }}</template>
        <template #cell-tokensPerMwh="{ row }">{{
          formatTokensPerMwh(row.tokens_per_mwh)
        }}</template>
        <template #cell-models="{ row }">{{
          row.models?.map((m) => m.model_name).join(", ") || NOT_MEASURED
        }}</template>
        <template #cell-diagnoses="{ row }">
          <AiFactoryDiagnosisChips :diagnoses="row.diagnoses ?? []" />
        </template>
      </OTable>
    </div>

    <AiFactoryWorkloadDrawer
      v-if="selected"
      :org-id="orgId"
      :params="params"
      :id="selected"
      @close="patchQuery({ workload: undefined })"
    />
  </AiFactoryPageChrome>
</template>

<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { computed } from "vue";
import { useRoute } from "vue-router";

import AiFactoryDiagnosisChips from "@/components/aiFactory/AiFactoryDiagnosisChips.vue";
import AiFactoryMissing from "@/components/aiFactory/AiFactoryMissing.vue";
import AiFactoryPageChrome from "@/components/aiFactory/AiFactoryPageChrome.vue";
import AiFactoryWorkloadDrawer from "@/components/aiFactory/AiFactoryWorkloadDrawer.vue";
import { useAiFactoryScope } from "@/composables/aiFactory/useAiFactoryScope";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import type { WorkloadKind, WorkloadRow } from "@/services/ai_factory";
import { aiFactoryWorkloadsQuery } from "@/services/ai_factory.queries";
import { useI18nTyped } from "@/types/i18n";
import {
  formatCount,
  formatGpuHours,
  formatMwh,
  formatTokens,
  formatTokensPerMwh,
  NOT_MEASURED,
} from "@/utils/aiFactory/format";

defineOptions({ name: "AiFactoryWorkloadsPage" });

const { t } = useI18nTyped();
const route = useRoute();
const { orgId, range, tenant, params, refresh, setRange, patchQuery } = useAiFactoryScope();

const kind = computed<WorkloadKind>(() =>
  route.query.kind === "inference" ? "inference" : "training",
);
const selected = computed(() =>
  typeof route.query.workload === "string" && route.query.workload
    ? route.query.workload
    : undefined,
);

const workloadsQuery = useQuery(() => ({
  ...aiFactoryWorkloadsQuery(orgId.value, params.value, kind.value),
  enabled: !!orgId.value,
}));
const data = computed(() => workloadsQuery.data.value);
const rows = computed(() => data.value?.workloads ?? []);

const setKind = (name: string | number) => patchQuery({ kind: String(name), workload: undefined });

const onRefresh = () => {
  refresh();
  void workloadsQuery.refetch();
};

const columns = computed<OTableColumnDef<WorkloadRow>[]>(() => {
  const base: OTableColumnDef<WorkloadRow>[] = [
    { id: "workload", header: t("aiFactory.workloads.columns.workload"), accessorKey: "hpc_job" },
    { id: "tenant", header: t("aiFactory.workloads.columns.tenant"), accessorKey: "tenant" },
    {
      id: "gpus",
      header: t("aiFactory.workloads.columns.gpus"),
      accessorKey: "gpu_count",
      meta: { align: "right" },
    },
    {
      id: "gpuHours",
      header: t("aiFactory.workloads.columns.gpuHours"),
      accessorKey: "gpu_hours",
      meta: { align: "right" },
    },
    {
      id: "energy",
      header: t("aiFactory.workloads.columns.energy"),
      accessorKey: "energy_mwh",
      meta: { align: "right" },
    },
    {
      id: "tokens",
      header: t("aiFactory.workloads.columns.tokens"),
      accessorKey: "tokens",
      meta: { align: "right" },
    },
    {
      id: "tokensPerMwh",
      header: t("aiFactory.workloads.columns.tokensPerMwh"),
      accessorKey: "tokens_per_mwh",
      meta: { align: "right" },
    },
  ];
  if (kind.value === "inference") {
    base.push({
      id: "models",
      header: t("aiFactory.workloads.columns.models"),
      accessorKey: "models",
    });
  }
  base.push({
    id: "diagnoses",
    header: t("aiFactory.workloads.columns.diagnoses"),
    accessorKey: "diagnoses",
    size: 320,
  });
  return base;
});
</script>
