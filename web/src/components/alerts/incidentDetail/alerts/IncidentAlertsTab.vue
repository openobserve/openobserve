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
  <!-- The end space is the last card's margin: as padding it would leave rows showing under a stuck pager. -->
  <div class="px-page-edge flex flex-1 flex-col gap-3 overflow-y-auto pt-4 [&>:last-child]:mb-6">
    <OCard variant="glass" class="shrink-0" data-test="incident-alerts-timeline">
      <OCardSection role="header" dense class="flex flex-wrap items-baseline gap-x-2">
        <h2 class="text-text-heading m-0 text-sm font-semibold">
          {{ t("alerts.incidents.v8.alerts.timeline") }}
        </h2>
        <span class="text-text-secondary text-xs">{{
          t("alerts.incidents.v8.alerts.dragHint")
        }}</span>
      </OCardSection>
      <OCardSection role="body" dense class="flex flex-col gap-2">
        <IncidentFiringTimeline
          v-model:selection="range"
          brush
          :lanes="lanes"
          :start="axis.start"
          :end="axis.end"
          :zone="live.zone"
          :active-mark="hovered?.markId ?? selected?.markId ?? null"
          @select="onMark"
        />
        <OButton
          v-if="alertRows.length > LANES_SHOWN"
          variant="ghost-primary"
          size="xs"
          class="w-fit"
          :aria-expanded="allLanes"
          data-test="incident-alerts-all-lanes"
          @click="allLanes = !allLanes"
          >{{
            allLanes
              ? t("alerts.incidents.v8.alerts.showFewerAlerts", { count: number(LANES_SHOWN) })
              : t("alerts.incidents.v8.alerts.showAllAlerts", { count: number(alertRows.length) })
          }}</OButton
        >
        <OInlineNotice
          v-if="activity.failed || activity.onCallFailed"
          :text="
            activity.failed
              ? t('alerts.incidents.v8.activity.loadFailed')
              : t('alerts.incidents.v8.activity.onCallFailed')
          "
          :action-label="t('common.retry')"
          data-test="incident-alerts-activity-error"
          action-data-test="incident-alerts-activity-retry"
          @action="activity.failed ? activity.refetch() : activity.refetchOnCall()"
        />
      </OCardSection>
    </OCard>

    <!-- Side by side, the card is as tall as the tab, so scrolling past the timeline shows it whole. -->
    <OCard
      variant="glass"
      class="shrink-0 overflow-clip! xl:@4xl/page:h-[calc(100%-0.75rem)] xl:@4xl/page:min-h-96"
      data-test="incident-alerts-firings"
    >
      <OCardSection role="header" dense class="flex flex-wrap items-baseline gap-x-2">
        <h2 class="text-text-heading m-0 text-sm font-semibold">
          {{ t("alerts.incidents.v8.alerts.allFirings") }}
        </h2>
        <span
          role="status"
          class="text-text-secondary text-xs tabular-nums"
          data-test="incident-alerts-count"
          >{{ countText }}</span
        >
      </OCardSection>
      <OCardSection
        role="body"
        dense
        class="grid grid-cols-[minmax(0,1fr)] items-start gap-3 xl:@4xl/page:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] xl:@4xl/page:grid-rows-[minmax(0,1fr)] xl:@4xl/page:items-stretch"
      >
        <!-- eslint-disable-next-line vuejs-accessibility/mouse-events-have-key-events -- hover only marks the firing on the timeline; selecting its row does the same -->
        <IncidentFiringsTable
          :key="incident.id"
          class="flex max-h-[max(16rem,33dvh)] min-w-0 flex-col xl:@4xl/page:max-h-none"
          :rows="shownRows"
          :selected="selected?.key ?? null"
          :picked="picked"
          :range="range"
          :zone="live.zone"
          @select="picked = $event.key"
          @hover="hovered = $event"
        />

        <div
          v-if="selected || !rows.length"
          class="border-card-glass-border rounded-default flex min-w-0 flex-col overflow-y-auto border"
        >
          <div v-if="selected" class="p-3">
            <IncidentFiringDetails
              :org-id="orgId"
              :row="selected"
              :rule="rule"
              :opened-incident="selected.markId === openedBy"
              :live="live"
            />
          </div>
          <h3
            class="text-text-secondary border-border-default m-0 px-3 py-2 text-sm font-semibold"
            :class="selected ? 'border-t' : ''"
            data-test="incident-trigger-details-header"
          >
            {{
              finding.isFinding
                ? t("alerts.incidents.findingDetailsHeader")
                : t("alerts.incidents.alertDetailsHeader")
            }}
          </h3>
          <div
            class="flex-auto shrink-0 overflow-x-auto p-3"
            data-test="incident-trigger-details-body"
          >
            <!-- A finding has no alert rule behind it, so the panel shows the finding. -->
            <IncidentFindingDetails
              v-if="finding.isFinding && !alerts.length"
              :facts="finding.facts"
            />
            <IncidentAlertRule v-else-if="rule" :alert="rule" />
            <p v-else class="text-text-secondary m-0 text-sm" data-test="incident-alert-no-rule">
              {{ noRuleText }}
            </p>
          </div>
        </div>
      </OCardSection>
    </OCard>
  </div>
</template>

<script setup lang="ts">
import { computed, onActivated, ref, watch } from "vue";
import IncidentFindingDetails from "@/components/alerts/IncidentFindingDetails.vue";
import { useOrgId } from "@/composables/query";
import OButton from "@/lib/core/Button/OButton.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import { getIntlLocale } from "@/locales";
import type {
  IncidentAlert,
  IncidentAlertDefinition,
  IncidentWithAlerts,
} from "@/services/incidents";
import { raw, useI18nTyped } from "@/types/i18n";
import { findingLabels } from "@/utils/incidents/findingDimensions";
import { useIncidentActivity } from "../activity/useIncidentActivity";
import type { IncidentFindingView } from "../composables/useIncidentFinding";
import type { IncidentLiveView } from "../composables/useIncidentLive";
import type { IncidentOnCallView } from "../composables/useIncidentOnCall";
import IncidentFiringTimeline from "../IncidentFiringTimeline.vue";
import type { FiringSelection, OpenTabEmits } from "../types";
import {
  activityLanes,
  alertLanes,
  firingRows,
  firingsWithin,
  LANES_SHOWN,
  ruleOf,
  timelineWindow,
  type FiringRow,
} from "./firingRows";
import IncidentAlertRule from "./IncidentAlertRule.vue";
import IncidentFiringDetails from "./IncidentFiringDetails.vue";
import IncidentFiringsTable from "./IncidentFiringsTable.vue";

const props = defineProps<{
  incident: IncidentWithAlerts;
  triggers: IncidentAlert[];
  /** Alert definitions, composites included. */
  alerts: IncidentAlertDefinition[];
  finding: IncidentFindingView;
  live: IncidentLiveView;
  /** The incident's pages; without them the People lane says nothing about on-call. */
  onCall?: IncidentOnCallView;
  /** An alert id or name to open on. */
  anchor?: string;
}>();

const emit = defineEmits<OpenTabEmits>();

const { t } = useI18nTyped();
const locale = getIntlLocale();
const number = (value: number) => raw(value.toLocaleString(locale));
const org = useOrgId();
const orgId = computed(() => props.incident.org_id || org.value);

const rows = computed(() =>
  firingRows(props.triggers, findingLabels(t, props.incident.group_values)),
);

// ── Timeline ────────────────────────────────────────────────────────────────

const activity = useIncidentActivity({
  get orgId() {
    return orgId.value;
  },
  get incident() {
    return props.incident;
  },
  get triggers() {
    return props.triggers;
  },
  get live() {
    return props.live;
  },
  get onCall() {
    return props.onCall;
  },
});

const allLanes = ref(false);
const alertRows = computed(() =>
  alertLanes(rows.value, {
    firing: t("alerts.incidents.v8.alerts.firing"),
    count: (firings) =>
      t("alerts.incidents.v8.alerts.firingCount", { count: number(firings) }, firings),
  }),
);
const otherLanes = computed(() => activityLanes(t, activity.entries));
const lanes = computed(() => [
  ...(allLanes.value ? alertRows.value : alertRows.value.slice(0, LANES_SHOWN)),
  ...otherLanes.value,
]);
const axis = computed(() =>
  timelineWindow([...alertRows.value, ...otherLanes.value], props.incident, props.live.now),
);

const range = ref<FiringSelection | null>(null);
const shownRows = computed(() => firingsWithin(rows.value, range.value));
const countText = computed(() =>
  range.value
    ? t("alerts.incidents.v8.alerts.inRange", {
        shown: number(shownRows.value.length),
        count: number(rows.value.length),
      })
    : t("alerts.incidents.v8.alerts.inIncident", { count: number(rows.value.length) }),
);

// ── The chosen firing ───────────────────────────────────────────────────────

const picked = ref<string | null>(null);
const hovered = ref<FiringRow | null>(null);
const selected = computed<FiringRow | null>(
  () => shownRows.value.find((row) => row.key === picked.value) ?? shownRows.value[0] ?? null,
);
const rule = computed(() => selected.value && ruleOf(props.alerts, selected.value.trigger));
const openedBy = computed(() => {
  const first = rows.value[rows.value.length - 1];
  return first?.alert_fired_at === props.incident.first_alert_at ? first.markId : null;
});

const noRuleText = computed(() => {
  const trigger = selected.value?.trigger;
  if (!trigger) return t("alerts.incidents.noAlertDetailsAvailable");
  if (trigger.alert_kind !== "external") return t("alerts.incidents.v8.alerts.ruleGone");
  return t("alerts.incidents.v8.alerts.ruleElsewhere", {
    source: raw(trigger.detected_source || t("alerts.incidents.v8.alerts.anotherTool")),
  });
});

const onMark = (markId: string) => {
  const row = rows.value.find((each) => each.markId === markId);
  if (!row) return emit("open-tab", "activity");
  // A mark outside the range is still a firing to look at, so the range gives way.
  if (!shownRows.value.includes(row)) range.value = null;
  picked.value = row.key;
};

const pickAnchor = () => {
  const { anchor } = props;
  if (!anchor) return;
  const row =
    rows.value.find(({ trigger }) => trigger.alert_id === anchor) ??
    rows.value.find((each) => each.alert_name === anchor);
  if (!row) return;
  range.value = null;
  picked.value = row.key;
};
watch(() => props.anchor, pickAnchor, { immediate: true });
// The page keeps this tab alive, and the same link can bring the reader back to it.
onActivated(pickAnchor);
watch(
  () => props.incident.id,
  () => {
    range.value = null;
    picked.value = null;
    allLanes.value = false;
  },
);
</script>
