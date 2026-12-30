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

<!-- Every firing at its exact time, a lane per alert. -->
<template>
  <OverviewCard
    :title="t('alerts.incidents.v8.overview.firings.title')"
    :note="model ? t('alerts.incidents.v8.overview.firings.note', { zone: zoneShort }) : undefined"
    :link="t('alerts.incidents.overview.alerts')"
    data-test="incident-overview-alerts"
    @link="$emit('open-tab', 'alertTriggers')"
  >
    <p v-if="!model" class="text-text-secondary text-sm" data-test="incident-overview-alerts-empty">
      {{ t("alerts.incidents.overview.noFirings") }}
    </p>
    <template v-else>
      <IncidentFiringTimeline
        :lanes="shown"
        :start="domain.start"
        :end="domain.end"
        :zone="live.zone"
        @select="$emit('open-tab', 'alertTriggers', alertOfMark($event))"
      >
        <template #label="{ lane }">
          <span class="flex min-w-0 items-center gap-1.5">
            <span
              class="size-2 shrink-0 rounded-xs"
              :style="seriesSwatch(((lane.series ?? 0) % SERIES_SLOTS) + 1)"
              aria-hidden="true"
            />
            <router-link
              v-if="alertRouteOf(lane.key)"
              :to="alertRouteOf(lane.key)!"
              class="text-text-heading hover:text-accent flex min-w-0 text-xs font-medium hover:underline"
              data-test="incident-overview-lane-name"
              ><OTruncatedText :tooltip="false">{{ lane.label }}</OTruncatedText
              ><OTooltip :content="tooltipOf(lane)"
            /></router-link>
            <OTruncatedText
              v-else
              class="text-text-heading min-w-0 text-xs font-medium"
              data-test="incident-overview-lane-name"
              >{{ lane.label }}</OTruncatedText
            >
          </span>
          <OTruncatedText class="text-text-secondary text-2xs">{{ lane.sub }}</OTruncatedText>
        </template>
      </IncidentFiringTimeline>
      <OButton
        v-if="lanes.length > SHOWN_LANES"
        variant="link"
        class="mt-1 text-xs no-underline! enabled:hover:underline!"
        data-test="incident-overview-lanes-more"
        @click="expanded = !expanded"
        >{{
          expanded
            ? t("alerts.incidents.overview.showFewer")
            : t(
                "alerts.incidents.overview.showMore",
                { count: lanes.length - SHOWN_LANES },
                lanes.length - SHOWN_LANES,
              )
        }}</OButton
      >
    </template>
  </OverviewCard>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { seriesSwatch } from "@/lib/data/SegmentedBar/OSegmentedBar.types";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { getIntlLocale } from "@/locales";
import type { IncidentAlert, IncidentWithAlerts } from "@/services/incidents";
import { raw, useI18nTyped } from "@/types/i18n";
import { alertNeedsWords, type PanelAlert } from "@/utils/incidents/incidentAlertPanel";
import type { OverviewLanes } from "@/utils/incidents/incidentOverview";
import type { IncidentLiveView } from "../composables/useIncidentLive";
import IncidentFiringTimeline from "../IncidentFiringTimeline.vue";
import type { FiringLane, OpenTabEmits } from "../types";
import { alertRoute } from "./alertDefinitions";
import { alertOfMark, firingLanes } from "./firingLanes";
import OverviewCard from "./OverviewCard.vue";
import { zoneName } from "./overviewText";

const SHOWN_LANES = 5;
// The chart palette has twelve series tokens.
const SERIES_SLOTS = 12;

const props = defineProps<{
  orgId: string;
  incident: IncidentWithAlerts;
  triggers: IncidentAlert[];
  live: IncidentLiveView;
  /** The firings per alert; null when nothing fired. */
  model: OverviewLanes | null;
}>();

defineEmits<OpenTabEmits>();

const { t } = useI18nTyped();
const locale = getIntlLocale();
const expanded = ref(false);

const lanes = computed(() => firingLanes(t, props.triggers, props.model, props.live.now));
const shown = computed(() => (expanded.value ? lanes.value : lanes.value.slice(0, SHOWN_LANES)));

/** The whole incident: until now while it is open, else until it closed. */
const domain = computed(() => {
  const marks = lanes.value.flatMap((lane) => lane.marks);
  let [start, end] = [Infinity, -Infinity];
  for (const { at } of marks) {
    if (at < start) start = at;
    if (at > end) end = at;
  }
  const { status, resolved_at: resolvedAt } = props.incident;
  return { start, end: Math.max(end, status === "resolved" ? (resolvedAt ?? 0) : props.live.now) };
});
const zoneShort = computed(() => zoneName(props.live.zone, domain.value.start));

const definitionOf = (alertId: string) =>
  props.incident.alerts?.find((alert) => alert.id === alertId);
const rowOf = (alertId: string) => props.live.rows?.find((row) => row.alert_id === alertId);

// External and AutoObserve firings have no alert of their own to open.
const alertRouteOf = (alertId: string) => {
  const kind = props.model?.lanes.find((lane) => lane.alertId === alertId)?.alertKind;
  if (kind && kind !== "internal") return null;
  const folder = rowOf(alertId)?.folder_id ?? definitionOf(alertId)?.folder_id;
  return alertRoute("alertDetail", props.orgId, alertId, folder);
};

const tooltipOf = (lane: FiringLane) => {
  const alert = (definitionOf(lane.key) ?? rowOf(lane.key)) as
    (PanelAlert & { stream_name?: string }) | undefined;
  const needs = alert && alertNeedsWords(t, alert, locale, true);
  if (!needs) return lane.label;
  const condition = alert.stream_name
    ? t("alerts.incidents.overview.condition", { stream: alert.stream_name, needs })
    : needs;
  return raw(`${lane.label}\n${condition}`);
};
</script>
