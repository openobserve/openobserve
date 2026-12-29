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
  <!-- A finding has no alert to correlate from: it links to its own stream instead. -->
  <div
    v-if="finding.logsRoute"
    class="px-page-edge relative flex min-w-0 flex-1 flex-col overflow-hidden pt-4 pb-2"
  >
    <div
      v-if="finding.loading"
      class="flex flex-1 items-center justify-center p-4"
      data-test="incident-finding-logs-loading"
    >
      <OSpinner />
    </div>
    <IssueLogsLink
      v-else
      :route="finding.logsRoute"
      :streams="finding.logStreams"
      :ended="finding.endedUs !== null"
    />
  </div>
  <div
    v-else
    class="flex h-full min-w-0 flex-1 flex-col pt-4"
    :class="unmatched ? 'overflow-x-hidden overflow-y-auto' : 'overflow-hidden pb-2'"
  >
    <IncidentTelemetryState
      :state="correlation.state"
      signal="logs"
      :empty-reason="correlation.data?.emptyReason"
      :error="correlation.error"
      @retry="correlation.refresh"
    >
      <div v-if="correlation.data" class="flex h-full flex-1 flex-col overflow-hidden">
        <div
          v-for="stream in correlation.alertLogStreams"
          :key="stream.stream_name"
          class="border-card-glass-border flex flex-wrap items-center gap-1.5 border-b border-solid px-3 py-1 text-xs"
          data-test="incident-alert-log-stream"
        >
          <span class="font-medium">{{ raw(stream.stream_name) }}</span>
          <OTag v-for="alert in stream.alerts" :key="alert.id" type="fieldTag"
            ><OIcon name="notifications-active" size="xs" class="me-0.5" />{{
              raw(alert.name)
            }}</OTag
          >
          <template v-if="stream.alert_condition">
            <span class="text-text-secondary">{{ t("correlation.alertFilteredBy") }}</span>
            <OTag type="fieldTag">{{ raw(stream.alert_condition) }}</OTag>
          </template>
        </div>
        <OInlineNotice
          v-for="name in correlation.blocked.logs"
          :key="name"
          class="px-3"
          wrap
          :text="t('correlation.alertLogsBlocked', { stream: name })"
          data-test="incident-alert-log-stream-blocked"
        />
        <IncidentLogs
          :key="incident.id"
          :incident="incident"
          :correlation="correlation"
          :anchor="anchor"
        />
      </div>
    </IncidentTelemetryState>
    <!-- What the cluster did needs no correlated stream, and Overview links to it. -->
    <IncidentClusterEvents
      v-if="unmatched"
      class="mx-page-edge mb-2"
      :org="org"
      :place="place"
      :range="wholeRange"
      :zone="zone"
      :reveal="anchor === CLUSTER_EVENTS_ANCHOR"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, toRef } from "vue";
import IssueLogsLink from "@/components/autoobserve/live/IssueLogsLink.vue";
import { useOrgId } from "@/composables/query";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import type { IncidentWithAlerts } from "@/services/incidents";
import { raw, useI18nTyped } from "@/types/i18n";
import type { IncidentCorrelationView } from "../composables/useIncidentCorrelation";
import type { IncidentFindingView } from "../composables/useIncidentFinding";
import { CLUSTER_EVENTS_ANCHOR, type OpenTabEmits } from "../types";
import IncidentClusterEvents from "./IncidentClusterEvents.vue";
import IncidentLogs from "./IncidentLogs.vue";
import IncidentTelemetryState from "./IncidentTelemetryState.vue";
import { useIncidentScene } from "./useIncidentScene";

const props = defineProps<{
  incident: IncidentWithAlerts;
  correlation: IncidentCorrelationView;
  finding: IncidentFindingView;
  /** The stream to open on, or the cluster events. */
  anchor?: string;
}>();

defineEmits<OpenTabEmits>();

const { t } = useI18nTyped();
const org = useOrgId();
const { zone, wholeRange, place } = useIncidentScene(
  toRef(props, "incident"),
  toRef(props, "correlation"),
);
const unmatched = computed(() => !["ready", "loading"].includes(props.correlation.state));
</script>
