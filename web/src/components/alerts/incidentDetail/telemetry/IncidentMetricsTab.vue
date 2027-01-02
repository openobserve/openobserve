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
    <IncidentTelemetryState
      :state="correlation.state"
      signal="metrics"
      :empty-reason="correlation.data?.emptyReason"
      :error="correlation.error"
      @retry="correlation.refresh"
    >
      <div v-if="correlation.data" class="min-w-0 flex-1 overflow-hidden">
        <TelemetryCorrelationDashboard
          mode="embedded-tabs"
          external-active-tab="metrics"
          :service-name="correlation.data.serviceName"
          :display-service-name="correlation.data.displayServiceName"
          :service-display="correlation.data.serviceDisplay"
          :matched-dimensions="correlation.data.matchedDimensions"
          :additional-dimensions="correlation.data.additionalDimensions"
          :matched-set-id="correlation.matchedSetId"
          :chip-dimensions="correlation.chipDimensions"
          :chip-groups="correlation.chipGroups"
          :log-streams="correlation.data.logStreams"
          :metric-streams="correlation.data.metricStreams"
          :trace-streams="correlation.data.traceStreams"
          :time-range="correlation.timeRange"
          hide-dimension-filters
          :alert-firings="correlation.alertFirings"
          :alerts-started-at="incident.first_alert_at"
          trust-server-data-check
          :served-time-range="correlation.data.servedTimeRange"
          :ai-metrics="aiMetrics"
          metric-query-actions
        />
      </div>
    </IncidentTelemetryState>
  </div>
</template>

<script setup lang="ts">
import { computed, toRef } from "vue";
import { useStore } from "vuex";
import { useOrgId } from "@/composables/query";
import TelemetryCorrelationDashboard from "@/plugins/correlation/TelemetryCorrelationDashboard.vue";
import type { IncidentWithAlerts } from "@/services/incidents";
import type { IncidentAnalysisState } from "../composables/useIncidentAnalysis";
import type { IncidentCorrelationView } from "../composables/useIncidentCorrelation";
import type { OpenTabEmits } from "../types";
import { useAiMetrics } from "./aiMetrics";
import IncidentTelemetryState from "./IncidentTelemetryState.vue";

const props = defineProps<{
  incident: IncidentWithAlerts;
  correlation: IncidentCorrelationView;
  /** The page's analysis, whose evidence names the metrics the AI read. */
  analysis?: IncidentAnalysisState;
}>();

defineEmits<OpenTabEmits>();

const store = useStore();
// The list also holds the org's pod and node metrics, which the correlation leaves out.
const metricNames = computed(
  () =>
    new Set([
      ...(props.correlation.data?.metricStreams ?? []).map((stream) => stream.stream_name),
      ...Object.keys(store.state.streams?.metrics ?? {}),
    ]),
);
const aiMetrics = useAiMetrics({
  org: useOrgId(),
  incident: toRef(props, "incident"),
  analysis: toRef(props, "analysis"),
  metrics: metricNames,
});
</script>
