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

<!-- Everything about the incident on one page: what needs attention first, the details last. -->
<template>
  <div class="px-page-edge flex flex-1 flex-col overflow-hidden pt-3 pb-2">
    <div
      class="@container flex flex-1 flex-col gap-2 overflow-y-auto"
      data-test="incident-overview"
    >
      <IncidentAttentionBanner
        :org-id="orgId"
        :incident="incident"
        :triggers="triggers"
        :on-call="onCall"
      />
      <IncidentCauseCard
        :incident="incident"
        :analysis="analysis"
        :grouped-by="groupedBy"
        :group-labels="groupLabels"
        :zone="live.zone"
        :now="live.now"
        @open-tab="openTab"
        @reanalyze="$emit('reanalyze')"
      >
        <IncidentCauseFacts
          :org-id="orgId"
          :incident="incident"
          :triggers="triggers"
          :semantic-groups="semanticGroups"
          :peak="peak"
          :earliest="changes.earliest"
          :zone="live.zone"
          :now="live.now"
          @open-tab="openTab"
        />
      </IncidentCauseCard>
      <div :class="PAIR">
        <IncidentNextSteps
          class="only:col-span-full"
          :org-id="orgId"
          :incident="incident"
          :analysis="analysis"
        />
        <IncidentOnCallPanel :on-call="onCall" />
      </div>
      <div :class="PAIR">
        <IncidentChangesCard
          v-if="hasChangeData"
          :changes="changes"
          :zone="live.zone"
          :first-firing="incident.first_alert_at"
          :no-logs-tab="finding.isFinding"
          @open-tab="openTab"
        />
        <IncidentKeyMoments
          class="only:col-span-full"
          :org-id="orgId"
          :incident="incident"
          :triggers="triggers"
          :live="live"
          :on-call="onCall"
          :earliest="changes.earliest"
          @open-tab="openTab"
        />
      </div>
      <IncidentFiringsCard
        :org-id="orgId"
        :incident="incident"
        :triggers="triggers"
        :live="live"
        :model="model"
        @open-tab="openTab"
      />
      <IncidentLinksStrip :incident="incident" :links="incident.links ?? []" />
      <IncidentDataChecklist :incident="incident" :changes="changes" :correlation="correlation" />
      <div :class="PAIR">
        <IncidentAffected
          :incident="incident"
          :triggers="triggers"
          :semantic-groups="semanticGroups"
          :time-range="timeRange"
          :now="live.now"
        />
        <IncidentDetailsCard
          :incident="incident"
          :triggers="triggers"
          :peak="peak"
          :zone="live.zone"
          :now="live.now"
        />
      </div>
      <AiFactoryImpactCard :incident-id="incident.id" />
      <p
        v-if="autoClose"
        class="text-text-secondary shrink-0 pb-1 text-xs"
        data-test="incident-overview-auto-close"
      >
        {{ autoClose }}
      </p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, toRef } from "vue";
import { useStore } from "vuex";
import AiFactoryImpactCard from "@/components/aiFactory/AiFactoryImpactCard.vue";
import IncidentLinksStrip from "@/components/alerts/incidentMap/IncidentLinksStrip.vue";
import type { IncidentAlert, IncidentWithAlerts } from "@/services/incidents";
import type { FieldAlias } from "@/services/service_streams";
import { raw, useI18nTyped } from "@/types/i18n";
import { overviewLanes, overviewPeak } from "@/utils/incidents/incidentOverview";
import type { IncidentAnalysisState } from "../composables/useIncidentAnalysis";
import type { IncidentCorrelationView } from "../composables/useIncidentCorrelation";
import type { IncidentFindingView } from "../composables/useIncidentFinding";
import type { IncidentLiveView } from "../composables/useIncidentLive";
import type { IncidentOnCallView } from "../composables/useIncidentOnCall";
import { isSecurityCase } from "../header/incidentHeader";
import type { IncidentTab } from "../incidentTabs";
import type { OpenTabEmits } from "../types";
import { incidentDimensions } from "./dimensions";
import IncidentAffected from "./IncidentAffected.vue";
import IncidentAttentionBanner from "./IncidentAttentionBanner.vue";
import IncidentCauseCard from "./IncidentCauseCard.vue";
import IncidentCauseFacts from "./IncidentCauseFacts.vue";
import IncidentChangesCard from "./IncidentChangesCard.vue";
import IncidentDataChecklist from "./IncidentDataChecklist.vue";
import IncidentDetailsCard from "./IncidentDetailsCard.vue";
import IncidentFiringsCard from "./IncidentFiringsCard.vue";
import IncidentKeyMoments from "./IncidentKeyMoments.vue";
import IncidentNextSteps from "./IncidentNextSteps.vue";
import IncidentOnCallPanel from "./IncidentOnCallPanel.vue";
import { hasSource, useIncidentChanges } from "./useIncidentChanges";

/** Two equal cards side by side where there is room; one alone takes the row. */
const PAIR = "grid shrink-0 gap-2 @4xl:grid-cols-2";

const props = defineProps<{
  orgId: string;
  incident: IncidentWithAlerts;
  triggers: IncidentAlert[];
  semanticGroups: FieldAlias[];
  /** The incident's padded window, microseconds. */
  timeRange: { startTime: number; endTime: number };
  live: IncidentLiveView;
  onCall: IncidentOnCallView;
  finding: IncidentFindingView;
  analysis: IncidentAnalysisState;
  /** What the telemetry tabs found; without it the data list says "Not checked". */
  correlation?: IncidentCorrelationView;
}>();

const emit = defineEmits<OpenTabEmits & { reanalyze: [] }>();
const openTab = (tab: IncidentTab, anchor?: string) => emit("open-tab", tab, anchor);

const { t } = useI18nTyped();
const store = useStore();

const resolved = computed(() => props.incident.status === "resolved");
const model = computed(() =>
  overviewLanes(props.triggers, props.live.zone, props.live.now, !resolved.value),
);
const peak = computed(() => overviewPeak(model.value));

const changes = useIncidentChanges(
  toRef(props, "orgId"),
  toRef(props, "incident"),
  toRef(props, "triggers"),
);
// Deploys that were looked for and not found say nothing about an org without deploy records.
const hasChangeData = computed(
  () =>
    hasSource(changes.eventsState) || changes.deploysState === "failed" || changes.rows.length > 0,
);

const groupedBy = computed(() => {
  // A finding opens its own incident, so no alert rule correlated it.
  if (props.finding.isFinding) return t("alerts.incidents.correlatedByFinding");
  const keyType = props.incident.key_type;
  switch (keyType?.toLowerCase()) {
    case "primary":
      return t("alerts.incidents.correlatedByServiceDiscovery");
    case "secondary":
      return t("alerts.incidents.correlatedBySemanticGroups");
    case "alert_id":
    case "alertid":
      return t("alerts.incidents.correlatedByAlertId");
    default:
      return keyType ? raw(keyType) : t("common.unknown");
  }
});

// Only a match on labels has labels to name; a finding or a lone alert has none.
const groupLabels = computed(() =>
  !props.finding.isFinding && /^(primary|secondary)$/i.test(props.incident.key_type ?? "")
    ? incidentDimensions(
        t,
        props.incident.group_values ?? {},
        props.triggers,
        props.semanticGroups,
      ).map((dimension) => String(dimension.label))
    : [],
);

const autoClose = computed(() => {
  const minutes = Number(store.state.zoConfig?.incidents_auto_resolve_minutes) || 0;
  // A security case closes by its organization's own rule.
  if (minutes <= 0 || resolved.value || isSecurityCase(props.incident)) return null;
  return minutes % 60
    ? t("alerts.incidents.v8.overview.autoCloseMinutes", { count: minutes }, minutes)
    : t("alerts.incidents.v8.overview.autoCloseHours", { count: minutes / 60 }, minutes / 60);
});
</script>
