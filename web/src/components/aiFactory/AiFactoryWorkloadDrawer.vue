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
  A workload's detail: where its GPU time went (by state, and by training step
  phase when reported), throughput and power over time, and the racks and
  hosts it ran on, linked to Fleet.
-->
<template>
  <ODrawer
    :open="true"
    side="right"
    size="xxl"
    :title="title"
    data-test="ai-factory-workload-drawer"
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
        <AiFactoryMissing :missing="detail.missing" hide-link />
        <dl
          class="grid grid-cols-2 gap-x-6 gap-y-1 text-sm md:grid-cols-4"
          data-test="ai-factory-workload-facts"
        >
          <div v-for="fact in facts" :key="fact.label" class="flex flex-col">
            <dt class="text-text-secondary text-xs">{{ fact.label }}</dt>
            <dd class="text-text-heading break-all tabular-nums">{{ fact.value }}</dd>
          </div>
        </dl>

        <section>
          <h3 class="text-text-heading mb-1 text-sm font-semibold">
            {{ t("aiFactory.workloads.detail.diagnoses") }}
          </h3>
          <AiFactoryDiagnosisChips :diagnoses="detail.workload.diagnoses ?? []" />
          <ul
            v-if="detail.workload.diagnoses?.length"
            class="text-text-secondary mt-1 list-disc ps-5 text-xs"
          >
            <li v-for="d in detail.workload.diagnoses" :key="d.code">{{ d.evidence }}</li>
          </ul>
        </section>

        <section data-test="ai-factory-workload-gpu-time">
          <h3 class="text-text-heading mb-1 text-sm font-semibold">
            {{ t("aiFactory.workloads.detail.where") }}
          </h3>
          <AiFactoryStateBar :by-state="detail.gpu_time.by_state" unit="gpu_hours" />
          <div class="mt-3">
            <h4 class="text-text-secondary mb-1 text-xs font-semibold">
              {{ t("aiFactory.workloads.detail.phases") }}
            </h4>
            <ul v-if="phases.length" class="flex flex-col gap-1" data-test="ai-factory-step-phases">
              <li v-for="phase in phases" :key="phase.name" class="flex items-center gap-2 text-xs">
                <span class="text-text-secondary w-32 truncate">{{ phase.name }}</span>
                <div class="bg-surface-subtle h-2 flex-1 overflow-hidden rounded-full">
                  <div class="bg-accent h-full" :style="{ width: `${phase.pct}%` }" />
                </div>
                <span class="text-text-heading w-20 text-end tabular-nums">{{
                  withUnit(phase.seconds, "s", 0)
                }}</span>
              </li>
            </ul>
            <span v-else class="text-text-secondary text-xs">{{
              t("aiFactory.workloads.detail.phasesNone")
            }}</span>
          </div>
        </section>

        <section>
          <h3 class="text-text-heading mb-1 text-sm font-semibold">
            {{ t("aiFactory.workloads.detail.trend") }}
          </h3>
          <AiFactoryChart
            :options="trendChart"
            :label="t('aiFactory.workloads.detail.trend')"
            data-test="ai-factory-workload-chart"
          />
        </section>

        <section class="flex flex-col gap-2">
          <div class="flex flex-wrap items-center gap-1" data-test="ai-factory-workload-racks">
            <span class="text-text-secondary text-xs">{{
              t("aiFactory.workloads.detail.racks")
            }}</span>
            <OButton
              v-for="rack in detail.racks"
              :key="rack"
              variant="outline"
              size="xs"
              @click="openFleet({ rack })"
              >{{ rack }}</OButton
            >
          </div>
          <div class="flex flex-wrap items-center gap-1" data-test="ai-factory-workload-hosts">
            <span class="text-text-secondary text-xs">{{
              t("aiFactory.workloads.detail.hosts")
            }}</span>
            <OButton
              v-for="host in detail.hosts"
              :key="host"
              variant="outline"
              size="xs"
              @click="openFleet({ host })"
              >{{ host }}</OButton
            >
          </div>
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
import AiFactoryStateBar from "@/components/aiFactory/AiFactoryStateBar.vue";
import { useAiFactoryChartTheme } from "@/composables/aiFactory/useAiFactoryChartTheme";
import { scopeQuery } from "@/composables/aiFactory/useAiFactoryScope";
import OButton from "@/lib/core/Button/OButton.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import type { AiFactoryParams } from "@/services/ai_factory";
import { aiFactoryWorkloadQuery } from "@/services/ai_factory.queries";
import { raw, useI18nTyped } from "@/types/i18n";
import { timeSeriesOption } from "@/utils/aiFactory/charts";
import {
  formatCount,
  formatDateTime,
  formatGpuHours,
  formatMwh,
  formatTokens,
  formatTokensPerMwh,
  NOT_MEASURED,
  withUnit,
} from "@/utils/aiFactory/format";

const props = defineProps<{ orgId: string; params: AiFactoryParams; id: string }>();

const emit = defineEmits<{ (e: "close"): void }>();

const { t } = useI18nTyped();
const route = useRoute();
const router = useRouter();
const theme = useAiFactoryChartTheme();

const query = useQuery(() => ({
  ...aiFactoryWorkloadQuery(props.orgId, props.id, props.params),
  enabled: !!props.orgId && !!props.id,
}));
const detail = computed(() => query.data.value);

const title = computed(() =>
  t("aiFactory.workloads.detail.title", {
    id: raw(detail.value?.workload.hpc_job ?? props.id),
  }),
);

const facts = computed(() => {
  const w = detail.value?.workload;
  if (!w) return [];
  const d = "aiFactory.workloads.detail";
  const text = (value: string | null | undefined) => value || NOT_MEASURED;
  return [
    { label: t(`${d}.cluster`), value: text(w.cluster) },
    { label: t(`${d}.job`), value: text(w.hpc_job) },
    { label: t(`${d}.started`), value: formatDateTime(w.start_time) },
    { label: t("aiFactory.workloads.columns.tenant"), value: text(w.tenant) },
    { label: t(`${d}.account`), value: text(w.account) },
    { label: t(`${d}.partition`), value: text(w.partition) },
    { label: t(`${d}.user`), value: text(w.user) },
    { label: t("aiFactory.workloads.columns.gpus"), value: formatCount(w.gpu_count) },
    { label: t("aiFactory.workloads.columns.gpuHours"), value: formatGpuHours(w.gpu_hours) },
    { label: t("aiFactory.workloads.columns.energy"), value: formatMwh(w.energy_mwh) },
    { label: t("aiFactory.workloads.columns.tokens"), value: formatTokens(w.tokens) },
    {
      label: t("aiFactory.workloads.columns.tokensPerMwh"),
      value: formatTokensPerMwh(w.tokens_per_mwh),
    },
    ...(w.models?.length
      ? [
          {
            label: t(`${d}.models`),
            value: w.models
              .map((m) => `${m.model_name} (${formatTokens(m.generated_tokens)})`)
              .join(", "),
          },
        ]
      : []),
  ];
});

const phases = computed(() => {
  const entries = Object.entries(detail.value?.gpu_time.step_phases ?? {});
  const total = entries.reduce((sum, [, seconds]) => sum + seconds, 0);
  return entries.map(([name, seconds]) => ({
    name,
    seconds,
    pct: total > 0 ? (seconds / total) * 100 : 0,
  }));
});

const trendChart = computed(() => {
  const points = detail.value?.timeseries ?? [];
  return timeSeriesOption(
    [
      {
        name: t("aiFactory.workloads.detail.tokensPerS"),
        color: theme.value.series[0],
        points: points.map((p) => [p.ts, p.tokens_per_s]),
      },
      {
        name: t("aiFactory.workloads.detail.gpuPower"),
        color: theme.value.series[2],
        axis: "right",
        points: points.map((p) => [p.ts, p.gpu_power_kw]),
      },
    ],
    theme.value,
    (v) => withUnit(v, "", 1, true).trim(),
    (v) => `${v} kW`,
  );
});

const openFleet = (target: { rack?: string; host?: string }) =>
  router.push({ name: "aiFactoryFleet", query: { ...scopeQuery(route.query), ...target } });
</script>
