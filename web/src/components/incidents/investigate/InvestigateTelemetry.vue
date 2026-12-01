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
  <section class="flex h-full min-h-0 flex-col gap-2">
    <OTabs
      :model-value="signal"
      :aria-label="t('alerts.incidents.investigate.tabs.telemetry')"
      @update:model-value="selectSignal"
    >
      <OTab
        v-for="item in signals"
        :key="item"
        :name="item"
        :label="t(`alerts.incidents.investigate.telemetry.${item}`)"
      />
    </OTabs>
    <p v-if="locked" class="text-text-secondary text-xs">{{ lockedReason }}</p>
    <OSkeleton v-else-if="correlation.isLoading.value" class="h-40 w-full" />
    <div
      v-else-if="correlation.isError.value"
      class="text-text-secondary flex flex-wrap items-center gap-2 text-xs"
    >
      {{ t("correlation.failedToLoad") }}
      <OButton variant="link" size="xs" @click="correlation.refetch()">{{
        t("common.retry")
      }}</OButton>
    </div>
    <template v-else-if="data && availability[signal]">
      <CorrelatedLogsTable
        v-if="signal === 'logs'"
        class="min-h-100 flex-1"
        :service-name="data.serviceName"
        :matched-dimensions="data.matchedDimensions"
        :log-streams="data.logStreams"
        source-stream="incidents"
        source-type="incidents"
        :time-range="window"
        :incident-context="context"
        hide-view-related-button
        hide-search-term-actions
        hide-dimension-filters
        hide-reset-filters-button
      />
      <TelemetryCorrelationDashboard
        v-else
        :key="signal"
        class="min-h-100 flex-1"
        mode="embedded-tabs"
        :external-active-tab="signal"
        :service-name="data.serviceName"
        :display-service-name="data.displayServiceName"
        :service-display="data.serviceDisplay"
        :matched-dimensions="data.matchedDimensions"
        :additional-dimensions="data.additionalDimensions"
        :matched-set-id="matchedSet"
        :log-streams="data.logStreams"
        :metric-streams="data.metricStreams"
        :trace-streams="data.traceStreams"
        :time-range="window"
        :incident-context="context"
        hide-dimension-filters
      />
    </template>
    <p v-else class="text-text-secondary text-xs">
      {{ t(`alerts.incidents.investigate.telemetry.empty.${signal}`) }}
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, ref } from "vue";
import { useRoute } from "vue-router";
import { useQuery } from "@tanstack/vue-query";
import { useLicenseLock } from "@/composables/useFeatureLock";
import OButton from "@/lib/core/Button/OButton.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import incidents, { type IncidentWithAlerts } from "@/services/incidents";
import { incidentKeys } from "@/services/incidents.querykeys";
import { useI18nTyped } from "@/types/i18n";

const CorrelatedLogsTable = defineAsyncComponent(
  () => import("@/plugins/correlation/CorrelatedLogsTable.vue"),
);
const TelemetryCorrelationDashboard = defineAsyncComponent(
  () => import("@/plugins/correlation/TelemetryCorrelationDashboard.vue"),
);

const props = defineProps<{ org: string; incident: IncidentWithAlerts; impactStart: number }>();
const { t } = useI18nTyped();
const route = useRoute();
const { locked, lockedReason } = useLicenseLock("correlation");
const signals = ["logs", "metrics", "traces"] as const;
const signal = ref<(typeof signals)[number]>("logs");
const end = Date.now() * 1_000;
const window = computed(() => ({
  startTime: Math.max(0, props.impactStart - 3_600_000_000),
  endTime: end,
}));
const context = computed(() => ({ incident: props.incident.id, back: route.fullPath }));

const correlation = useQuery(() => {
  const { org, incident } = props;
  const range = window.value;
  return {
    queryKey: [...incidentKeys.detail(org, incident.id), "correlated-telemetry", range],
    enabled: !locked.value,
    queryFn: () =>
      incidents.getCorrelatedStreams(org, incident, t, {
        triggers: incident.triggers,
        window: range,
      }),
  };
});
const data = correlation.data;
const matchedSet = computed(() => data.value?.correlationData?.matched_set_id ?? undefined);
const availability = computed(() => ({
  logs: !!data.value?.logStreams.length,
  metrics: !!data.value?.metricStreams.length,
  traces: !!data.value?.traceStreams.length,
}));

function selectSignal(value: unknown) {
  const item = signals.find((entry) => entry === value);
  if (item) signal.value = item;
}
</script>
