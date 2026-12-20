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
  A tenant's detail: its SLA status, GPU-hours and throughput over time, its
  workloads with their efficiency, and its open incidents. Money appears only
  when the server sent it.
-->
<template>
  <ODrawer
    :open="true"
    side="right"
    size="xxl"
    :title="title"
    data-test="ai-factory-tenant-drawer"
    @update:open="(open: boolean) => !open && emit('close')"
  >
    <div class="flex flex-col gap-4 pb-6">
      <OInlineNotice
        v-if="query.error.value"
        variant="error"
        :text="t('aiFactory.common.loadFailed')"
      />
      <OSpinner v-else-if="query.isPending.value" />
      <template v-else-if="detail">
        <AiFactoryMissing :missing="detail.missing" />

        <section data-test="ai-factory-tenant-sla">
          <h3 class="text-text-heading mb-1 text-sm font-semibold">
            {{ t("aiFactory.tenants.detail.sla") }}
          </h3>
          <dl
            v-if="detail.tenant.sla"
            class="grid grid-cols-2 gap-x-6 gap-y-1 text-sm md:grid-cols-4"
          >
            <div class="flex flex-col">
              <dt class="text-text-secondary text-xs">
                {{ t("aiFactory.tenants.columns.attainment") }}
              </dt>
              <dd class="text-text-heading tabular-nums">
                {{ formatPct(detail.tenant.sla.attainment_pct) }}
                <span
                  v-if="detail.tenant.sla.partial_period"
                  class="text-text-secondary text-xs"
                  data-test="ai-factory-sla-partial"
                  >{{ t("aiFactory.tenants.partialPeriod") }}</span
                >
              </dd>
            </div>
            <div class="flex flex-col">
              <dt class="text-text-secondary text-xs">{{ slaKind }}</dt>
              <dd class="text-text-heading tabular-nums">
                {{
                  t("aiFactory.tenants.attained", {
                    attained: formatTokensPerSecond(detail.tenant.sla.attained),
                    target: formatTokensPerSecond(detail.tenant.sla.target),
                  })
                }}
              </dd>
            </div>
            <div class="flex flex-col">
              <dt class="text-text-secondary text-xs">
                {{ t("aiFactory.tenants.columns.exposure") }}
              </dt>
              <dd class="text-text-heading tabular-nums">
                {{ formatMoney(detail.tenant.sla.exposure) }}
                <span v-if="detail.tenant.sla.exposure" class="text-text-secondary text-xs">{{
                  t("aiFactory.tenants.exposureProjection")
                }}</span>
              </dd>
            </div>
          </dl>
          <span v-else class="text-text-secondary text-sm">{{
            t("aiFactory.tenants.detail.slaNone")
          }}</span>
        </section>

        <section>
          <h3 class="text-text-heading mb-1 text-sm font-semibold">
            {{ t("aiFactory.tenants.detail.trend") }}
          </h3>
          <AiFactoryChart
            :options="trendChart"
            :label="t('aiFactory.tenants.detail.trend')"
            data-test="ai-factory-tenant-chart"
          />
        </section>

        <section>
          <h3 class="text-text-heading mb-1 text-sm font-semibold">
            {{ t("aiFactory.tenants.detail.workloads") }}
          </h3>
          <OTable
            :data="detail.workloads"
            :columns="columns"
            row-key="id"
            pagination="none"
            :show-global-filter="false"
            :empty-message="t('aiFactory.empty.noWorkloads')"
            data-test="ai-factory-tenant-workloads"
            @row-click="(row: WorkloadRow) => openWorkload(row)"
          >
            <template #cell-workload="{ row }">{{ row.hpc_job ?? row.id }}</template>
            <template #cell-gpuHours="{ row }">{{ formatGpuHours(row.gpu_hours) }}</template>
            <template #cell-tokensPerMwh="{ row }">{{
              formatTokensPerMwh(row.tokens_per_mwh)
            }}</template>
            <template #cell-diagnoses="{ row }">
              <AiFactoryDiagnosisChips :diagnoses="row.diagnoses ?? []" />
            </template>
          </OTable>
        </section>

        <section data-test="ai-factory-tenant-incidents">
          <h3 class="text-text-heading mb-1 text-sm font-semibold">
            {{ t("aiFactory.tenants.detail.incidents") }}
          </h3>
          <ul v-if="detail.incidents.length" class="flex flex-col gap-1">
            <li
              v-for="incident in detail.incidents"
              :key="incident.id"
              class="flex items-center gap-2 text-sm"
            >
              <OButton variant="ghost-primary" size="xs" @click="openIncident(incident.id)">{{
                incident.title
              }}</OButton>
              <span class="text-text-secondary text-xs">{{ incident.severity }}</span>
              <span class="text-text-secondary ms-auto text-xs tabular-nums">
                {{ formatCount(incident.gpus_affected) }} {{ t("aiFactory.common.gpus") }}
              </span>
            </li>
          </ul>
          <span v-else class="text-text-secondary text-sm">{{
            t("aiFactory.empty.noIncidents")
          }}</span>
        </section>
      </template>
    </div>
  </ODrawer>
</template>

<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { computed } from "vue";
import { useRoute, useRouter } from "vue-router";

import AiFactoryChart from "@/components/aiFactory/AiFactoryChart.vue";
import AiFactoryDiagnosisChips from "@/components/aiFactory/AiFactoryDiagnosisChips.vue";
import AiFactoryMissing from "@/components/aiFactory/AiFactoryMissing.vue";
import { useAiFactoryChartTheme } from "@/composables/aiFactory/useAiFactoryChartTheme";
import { scopeQuery } from "@/composables/aiFactory/useAiFactoryScope";
import OButton from "@/lib/core/Button/OButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import type { AiFactoryParams, WorkloadRow } from "@/services/ai_factory";
import { aiFactoryTenantQuery } from "@/services/ai_factory.queries";
import { raw, useI18nTyped } from "@/types/i18n";
import { timeSeriesOption } from "@/utils/aiFactory/charts";
import {
  formatCount,
  formatGpuHours,
  formatMoney,
  formatPct,
  formatTokensPerMwh,
  formatTokensPerSecond,
  withUnit,
} from "@/utils/aiFactory/format";

const props = defineProps<{ orgId: string; params: AiFactoryParams; id: string }>();

const emit = defineEmits<{ (e: "close"): void }>();

const { t } = useI18nTyped();
const route = useRoute();
const router = useRouter();
const theme = useAiFactoryChartTheme();

const query = useQuery(() => ({
  ...aiFactoryTenantQuery(props.orgId, props.id, props.params),
  enabled: !!props.orgId && !!props.id,
}));
const detail = computed(() => query.data.value);

const title = computed(() =>
  t("aiFactory.tenants.detail.title", {
    name: raw(detail.value?.tenant.display_name ?? props.id),
  }),
);

const slaKind = computed(() => {
  const kind = detail.value?.tenant.sla?.kind;
  return kind ? t(`aiFactory.settings.slas.kinds.${kind}`) : "";
});

const trendChart = computed(() => {
  const points = detail.value?.timeseries ?? [];
  return timeSeriesOption(
    [
      {
        name: t("aiFactory.tenants.detail.gpuHours"),
        color: theme.value.series[0],
        points: points.map((p) => [p.ts, p.gpu_hours]),
      },
      {
        name: t("aiFactory.tenants.detail.tokensPerS"),
        color: theme.value.series[1],
        axis: "right",
        points: points.map((p) => [p.ts, p.tokens_per_s]),
      },
    ],
    theme.value,
    undefined,
    (v) => withUnit(v, "", 1, true).trim(),
  );
});

const columns = computed<OTableColumnDef<WorkloadRow>[]>(() => [
  { id: "workload", header: t("aiFactory.workloads.columns.workload"), accessorKey: "hpc_job" },
  {
    id: "gpuHours",
    header: t("aiFactory.workloads.columns.gpuHours"),
    accessorKey: "gpu_hours",
    meta: { align: "right" },
  },
  {
    id: "tokensPerMwh",
    header: t("aiFactory.workloads.columns.tokensPerMwh"),
    accessorKey: "tokens_per_mwh",
    meta: { align: "right" },
  },
  {
    id: "diagnoses",
    header: t("aiFactory.workloads.columns.diagnoses"),
    accessorKey: "diagnoses",
    size: 280,
  },
]);

const openWorkload = (row: WorkloadRow) =>
  router.push({
    name: "aiFactoryWorkloads",
    query: { ...scopeQuery(route.query), kind: row.kind, workload: row.id },
  });

const openIncident = (id: string) =>
  router.push({ name: "incidentDetail", params: { id }, query: { org_identifier: props.orgId } });
</script>
