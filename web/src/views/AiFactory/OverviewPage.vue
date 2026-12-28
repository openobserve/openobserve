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
  AI Factory overview: what the megawatts became. KPIs, power attribution with
  its consistency checks, the tokens-per-MWh trend, the rack grid and the open
  incidents ranked by GPUs affected.
-->
<template>
  <AiFactoryPageChrome
    title-data-test="ai-factory-overview-title"
    :range="range"
    :loading="isFetching"
    :freshness="overview?.freshness"
    :tenant="tenant"
    @date-change="setRange"
    @refresh="onRefresh"
  >
    <OEmptyState
      v-if="showEmpty"
      illustration="data-scene"
      :title="t('aiFactory.empty.title')"
      :description="t('aiFactory.empty.description')"
      data-test="ai-factory-empty"
    />

    <div v-else class="flex flex-col gap-4 pb-6" data-test="ai-factory-overview">
      <OInlineNotice
        v-if="error"
        variant="error"
        :text="t('aiFactory.common.loadFailed')"
        :action-label="t('aiFactory.common.retry')"
        data-test="ai-factory-overview-error"
        @action="onRefresh"
      />

      <AiFactoryMissing :missing="missing" />

      <AiFactoryKpiRow :items="kpiItems" :loading="isPending" />

      <div class="grid grid-cols-1 gap-4 xl:grid-cols-2 xl:@max-4xl/page:grid-cols-1">
        <OCard>
          <OCardSection>
            <h3 class="text-text-heading mb-2 text-sm font-semibold">
              {{ t("aiFactory.overview.attribution.title") }}
            </h3>
            <AiFactoryDashboardLinks :items="facilityLinks" class="mb-2" />
            <AiFactoryPowerAttribution v-if="attribution" :attribution="attribution" />
            <OSpinner v-else-if="isPending" />
            <span v-else class="text-text-secondary text-sm">{{
              t("aiFactory.common.notMeasured")
            }}</span>
          </OCardSection>
        </OCard>

        <OCard>
          <OCardSection>
            <h3 class="text-text-heading mb-2 text-sm font-semibold">
              {{ t("aiFactory.overview.racks.title") }}
            </h3>
            <AiFactoryRackGrid
              v-if="overview?.racks?.length"
              :racks="overview.racks"
              @select="openRack"
            />
            <span v-else class="text-text-secondary text-sm" data-test="ai-factory-no-racks">{{
              t("aiFactory.empty.noRacks")
            }}</span>
            <p v-if="overview?.racks?.length" class="text-text-secondary mt-1 text-xs">
              {{ t("aiFactory.overview.racks.hint") }}
            </p>
          </OCardSection>
        </OCard>
      </div>

      <div class="grid grid-cols-1 gap-4 xl:grid-cols-2 xl:@max-4xl/page:grid-cols-1">
        <OCard v-for="chart in trendCharts" :key="chart.key">
          <OCardSection>
            <h3 class="text-text-heading mb-1 text-sm font-semibold">
              {{ chart.title }}
            </h3>
            <AiFactoryChart
              v-if="overview?.trend?.length"
              :options="chart.options"
              :label="chart.title"
              :data-test="`ai-factory-trend-${chart.key}`"
            />
            <span v-else class="text-text-secondary text-sm">{{
              t("aiFactory.overview.trend.empty")
            }}</span>
          </OCardSection>
        </OCard>
      </div>

      <OCard>
        <OCardSection>
          <h3 class="text-text-heading mb-2 text-sm font-semibold">
            {{ t("aiFactory.overview.incidents.title") }}
          </h3>
          <ul v-if="incidents.length" class="flex flex-col gap-1" data-test="ai-factory-incidents">
            <li
              v-for="incident in incidents"
              :key="incident.id"
              class="border-border-default flex items-center gap-3 border-b py-1.5 text-sm last:border-b-0"
              :data-test="`ai-factory-incident-${incident.id}`"
            >
              <OTag type="incidentStatus" :value="incident.status" size="sm" />
              <OButton variant="ghost-primary" size="xs" @click="openIncident(incident.id)">{{
                incident.title
              }}</OButton>
              <span class="text-text-secondary text-xs">{{ incident.severity }}</span>
              <span class="text-text-secondary ms-auto text-xs tabular-nums">
                {{ t("aiFactory.overview.incidents.racks") }}:
                {{ incident.racks.join(", ") || "—" }}
              </span>
              <span class="text-text-heading w-28 text-end text-xs tabular-nums">
                {{ formatCount(incident.gpus_affected) }} {{ t("aiFactory.common.gpus") }}
              </span>
            </li>
          </ul>
          <span v-else class="text-text-secondary text-sm" data-test="ai-factory-no-incidents">{{
            t("aiFactory.empty.noIncidents")
          }}</span>
        </OCardSection>
      </OCard>
    </div>
  </AiFactoryPageChrome>
</template>

<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { computed, onMounted } from "vue";
import { useRouter } from "vue-router";

import AiFactoryChart from "@/components/aiFactory/AiFactoryChart.vue";
import AiFactoryDashboardLinks, {
  type AiFactoryDashboardLinkItem,
} from "@/components/aiFactory/AiFactoryDashboardLinks.vue";
import AiFactoryKpiRow, { type KpiItem } from "@/components/aiFactory/AiFactoryKpiRow.vue";
import AiFactoryMissing from "@/components/aiFactory/AiFactoryMissing.vue";
import AiFactoryPageChrome from "@/components/aiFactory/AiFactoryPageChrome.vue";
import AiFactoryPowerAttribution from "@/components/aiFactory/AiFactoryPowerAttribution.vue";
import AiFactoryRackGrid from "@/components/aiFactory/AiFactoryRackGrid.vue";
import { useAiFactoryChartTheme } from "@/composables/aiFactory/useAiFactoryChartTheme";
import { useAiFactoryDetection } from "@/composables/aiFactory/useAiFactoryDetection";
import { scopeQuery, useAiFactoryScope } from "@/composables/aiFactory/useAiFactoryScope";
import OButton from "@/lib/core/Button/OButton.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { aiFactoryOverviewQuery } from "@/services/ai_factory.queries";
import { useI18nTyped } from "@/types/i18n";
import { timeSeriesOption } from "@/utils/aiFactory/charts";
import { facilityLink } from "@/utils/aiFactory/dashboards";
import {
  formatCostPer1m,
  formatCount,
  formatMoney,
  formatMw,
  formatPct,
  formatPue,
  formatTokensPerMwh,
  NOT_MEASURED,
  withUnit,
} from "@/utils/aiFactory/format";

defineOptions({ name: "AiFactoryOverviewPage" });

const { t } = useI18nTyped();
const router = useRouter();
const theme = useAiFactoryChartTheme();
const { orgId, range, tenant, params, refresh, setRange } = useAiFactoryScope();
const detection = useAiFactoryDetection();

const facilityLinks = computed<AiFactoryDashboardLinkItem[]>(() => [
  {
    key: "facility",
    label: "aiFactory.dashboardLinks.energy",
    to: facilityLink(router.currentRoute.value.query, { tab: "energy_pue" }),
  },
]);

const enabled = computed(() => !!orgId.value);

const overviewQuery = useQuery(() => ({
  ...aiFactoryOverviewQuery(orgId.value, params.value),
  enabled: enabled.value,
}));

const overview = computed(() => overviewQuery.data.value);
const attribution = computed(() => overview.value?.attribution);
const isPending = computed(() => overviewQuery.isPending.value);
const isFetching = computed(() => overviewQuery.isFetching.value);
const error = computed(() => overviewQuery.error.value);

const missing = computed(() => overview.value?.missing ?? []);

const showEmpty = computed(
  () => detection.state.value === "undetected" && !overview.value && !isPending.value,
);

const incidents = computed(() =>
  [...(overview.value?.incidents ?? [])].sort(
    (a, b) => (b.gpus_affected ?? -1) - (a.gpus_affected ?? -1),
  ),
);

const kpiItems = computed<KpiItem[]>(() => {
  const k = overview.value?.kpis;
  const items: KpiItem[] = [
    {
      key: "training",
      label: t("aiFactory.overview.kpi.trainingTokensPerMwh"),
      value: formatTokensPerMwh(k?.training_tokens_per_mwh),
    },
    {
      key: "generated",
      label: t("aiFactory.overview.kpi.generatedTokensPerMwh"),
      value: formatTokensPerMwh(k?.generated_tokens_per_mwh),
    },
    {
      key: "stranded",
      label: t("aiFactory.overview.kpi.strandedMw"),
      value: formatMw(k?.stranded_mw),
      warn: (k?.stranded_mw ?? 0) > 0,
    },
    {
      key: "idle",
      label: t("aiFactory.overview.kpi.idleGpuPct"),
      value: formatPct(k?.idle_gpu_pct),
    },
    {
      key: "pue",
      label: t("aiFactory.overview.kpi.pue"),
      value: formatPue(k?.pue),
      sub: t("aiFactory.overview.kpi.pueContext"),
    },
  ];
  if (k?.sla_exposure) {
    items.push({
      key: "sla",
      label: t("aiFactory.overview.kpi.slaExposure"),
      value: formatMoney(k.sla_exposure),
      sub: t("aiFactory.overview.kpi.slaProjection"),
      warn: k.sla_exposure.amount > 0,
    });
  }
  if (k?.energy_cost_per_1m_tokens) {
    const cost = k.energy_cost_per_1m_tokens;
    items.push(
      {
        key: "cost-training",
        label: t("aiFactory.overview.kpi.energyCost"),
        value: formatCostPer1m(cost.training, cost.currency),
        sub: t("aiFactory.overview.kpi.energyCostTraining"),
      },
      {
        key: "cost-generated",
        label: t("aiFactory.overview.kpi.energyCost"),
        value: formatCostPer1m(cost.generated, cost.currency),
        sub: t("aiFactory.overview.kpi.energyCostGenerated"),
      },
    );
  }
  return items;
});

const trendCharts = computed(() => {
  const trend = overview.value?.trend ?? [];
  const build = (key: "training" | "generated", color: string) => {
    const field = `${key}_tokens_per_mwh` as const;
    return {
      key,
      title: t(`aiFactory.overview.kpi.${key}TokensPerMwh`),
      options: timeSeriesOption(
        [
          {
            name: t(`aiFactory.overview.trend.${key}`),
            color,
            points: trend.map((p) => [p.ts, p[field]]),
          },
        ],
        theme.value,
        (value) => withUnit(value, "", 1, true).trim() || NOT_MEASURED,
      ),
    };
  };
  return [build("training", theme.value.series[0]), build("generated", theme.value.series[1])];
});

const onRefresh = () => {
  refresh();
  void overviewQuery.refetch();
};

const openRack = (rack: string) =>
  router.push({
    name: "aiFactoryFleet",
    query: { ...scopeQuery(router.currentRoute.value.query), rack },
  });

const openIncident = (id: string) =>
  router.push({ name: "incidentDetail", params: { id }, query: { org_identifier: orgId.value } });

onMounted(() => void detection.refresh());
</script>
