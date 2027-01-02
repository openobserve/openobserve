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
  <div class="px-page-edge flex h-full min-w-0 flex-1 flex-col overflow-hidden pt-4 pb-2">
    <div
      v-if="canRefresh"
      class="border-card-glass-border flex flex-wrap items-center gap-2 border-b border-solid px-4 py-2"
    >
      <span class="text-xs">{{ t("alerts.incidents.showingCorrelatedTraces") }}</span>
      <OButton variant="ghost" size="icon-sm" @click="correlation.refresh"
        ><OIcon name="refresh" size="sm" /><OTooltip
          :content="t('alerts.incidents.refreshCorrelatedData')"
      /></OButton>
      <div class="ms-auto flex flex-wrap items-center gap-2">
        <OSelect
          v-if="windowOptions.length > 1"
          v-model="traceWindow"
          size="sm"
          class="w-52"
          :options="windowOptions"
          :aria-label="t('alerts.incidents.v8.telemetry.rangeLabel')"
          data-test="incident-traces-range"
        />
        <TelemetryScopeSwitch v-if="scope.target" v-model="scope.scope" :target="scope.target" />
      </div>
    </div>
    <IncidentTelemetryState
      :state="correlation.state"
      signal="traces"
      :empty-reason="correlation.data?.emptyReason"
      :error="correlation.error"
      @retry="correlation.refresh"
    >
      <template #empty>
        <p
          v-if="orgHasTraces === false"
          class="text-text-secondary max-w-125 text-center text-sm"
          data-test="incident-traces-org-empty"
        >
          {{ t("alerts.incidents.v8.telemetry.orgSendsNoTraces") }}
        </p>
        <OButton
          variant="outline"
          size="sm"
          class="mt-3"
          data-test="incident-traces-set-up"
          @click="setUpTraces"
          >{{ t("alerts.incidents.v8.telemetry.setUpTraces") }}</OButton
        >
      </template>
      <div v-if="correlation.data" class="flex min-w-0 flex-1 flex-col overflow-hidden">
        <OInlineNotice
          v-for="name in correlation.blocked.traces"
          :key="name"
          class="px-3"
          wrap
          :text="t('correlation.alertLogsBlocked', { stream: name })"
          data-test="incident-alert-trace-stream-blocked"
        />
        <OInlineNotice
          v-if="scope.leftOut.length"
          class="px-3"
          wrap
          :text="t('alerts.incidents.v8.telemetry.leftOut', { streams: scope.leftOut.join(', ') })"
          data-test="incident-traces-left-out"
        />
        <OEmptyState
          v-if="!correlation.data.traceStreams.length"
          size="hero"
          illustration="trace"
          class="flex-1"
          :title="
            service && !correlation.blocked.traces.length
              ? t('alerts.incidents.v8.telemetry.noTracesFor', { service })
              : t('alerts.incidents.noCorrelatedTraces')
          "
          :description="emptyReason"
          data-test="incident-traces-none"
        >
          <template v-if="!correlation.blocked.traces.length" #actions>
            <OButton
              variant="primary"
              size="sm"
              data-test="incident-traces-set-up"
              @click="setUpTraces"
              >{{ t("alerts.incidents.v8.telemetry.setUpTraces") }}</OButton
            >
          </template>
        </OEmptyState>
        <!-- The dashboard reads its streams and range once, so another choice starts a new one. -->
        <div v-else class="min-h-0 flex-1 overflow-hidden">
          <TelemetryCorrelationDashboard
            :key="`${scope.scope}|${traceWindow}`"
            mode="embedded-tabs"
            external-active-tab="traces"
            :service-name="correlation.data.serviceName"
            :display-service-name="correlation.data.displayServiceName"
            :service-display="correlation.data.serviceDisplay"
            :matched-dimensions="correlation.data.matchedDimensions"
            :additional-dimensions="correlation.data.additionalDimensions"
            :log-streams="correlation.data.logStreams"
            :metric-streams="correlation.data.metricStreams"
            :trace-streams="scope.streams"
            :time-range="range"
            hide-dimension-filters
          />
        </div>
      </div>
    </IncidentTelemetryState>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, toRef, watch } from "vue";
import { useRouter } from "vue-router";
import { useQuery } from "@tanstack/vue-query";
import { useOrgId } from "@/composables/query";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import TelemetryCorrelationDashboard from "@/plugins/correlation/TelemetryCorrelationDashboard.vue";
import type { IncidentWithAlerts } from "@/services/incidents";
import { streamNameListQuery } from "@/services/stream.queries";
import { useI18nTyped } from "@/types/i18n";
import type { IncidentCorrelationView } from "../composables/useIncidentCorrelation";
import type { OpenTabEmits } from "../types";
import IncidentTelemetryState from "./IncidentTelemetryState.vue";
import TelemetryScopeSwitch from "./TelemetryScopeSwitch.vue";
import { traceWindows, type TraceWindow } from "./traceWindows";
import { useTelemetryScope } from "./useTelemetryScope";

const props = defineProps<{ incident: IncidentWithAlerts; correlation: IncidentCorrelationView }>();

defineEmits<OpenTabEmits>();

const { t } = useI18nTyped();
const router = useRouter();
const org = useOrgId();

const canRefresh = computed(
  () =>
    props.correlation.state !== "locked" &&
    props.correlation.state !== "loading" &&
    !!props.correlation.data?.traceStreams.length,
);

const scope = useTelemetryScope({
  org,
  type: "traces",
  streams: computed(() => props.correlation.data?.traceStreams ?? []),
  firings: toRef(() => props.correlation.alertFirings),
  groups: toRef(() => props.correlation.semanticGroups),
});
const traceWindow = ref<TraceWindow>("whole");
watch(
  () => props.incident.id,
  () => {
    scope.scope = "incident";
    traceWindow.value = "whole";
  },
);

const windows = computed(() =>
  traceWindows(props.correlation.alertFirings, props.correlation.timeRange),
);
const windowOptions = computed(() =>
  [...windows.value.keys()].map((value) => ({
    value,
    label: t(`alerts.incidents.v8.telemetry.traceWindow.${value}`),
  })),
);
const range = computed(() => windows.value.get(traceWindow.value) ?? props.correlation.timeRange);

// Without a matched service the name is made up from the dimensions, so it isn't shown.
const service = computed(() => {
  const { displayServiceName, serviceName } = props.correlation.data ?? {};
  if (displayServiceName) return displayServiceName;
  const madeUp =
    serviceName?.startsWith("dimension-match-") || serviceName === t("traces.unknownService");
  return madeUp ? "" : serviceName;
});
const noStreams = computed(
  () => !!props.correlation.data && !props.correlation.data.traceStreams.length,
);
const orgStreams = useQuery(() => ({
  ...streamNameListQuery(org.value, "traces"),
  enabled: !!org.value && noStreams.value,
}));
/** Null while unknown, so no reason is given that may be wrong. */
const orgHasTraces = computed(() =>
  orgStreams.data.value ? orgStreams.data.value.length > 0 : null,
);
const emptyReason = computed(() => {
  // The notice above already says why the alert's own stream isn't shown.
  if (orgHasTraces.value === null || props.correlation.blocked.traces.length) return undefined;
  return orgHasTraces.value
    ? t("alerts.incidents.v8.telemetry.serviceSendsNoTraces")
    : t("alerts.incidents.v8.telemetry.orgSendsNoTraces");
});

const setUpTraces = () =>
  void router.push({ name: "ingestTraces", query: { org_identifier: org.value } });
</script>
