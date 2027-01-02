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

<!-- What is affected, how often it fired, since when, and whether it happened before. -->
<template>
  <div
    class="border-border-default bg-border-default rounded-default grid gap-px overflow-hidden border @md:grid-cols-2"
    :class="repeat ? '@3xl:grid-cols-4' : '@3xl:grid-cols-3'"
    data-test="incident-facts"
  >
    <OverviewFact
      icon="deployed-code"
      tone="teal"
      :label="t('alerts.incidents.v8.overview.facts.affected')"
      data-test="incident-fact-affected"
    >
      <dd class="max-w-full min-w-0">
        <OButton
          v-if="target && mapBuilt"
          variant="link"
          class="text-start text-base font-semibold wrap-anywhere whitespace-normal!"
          data-test="incident-fact-target"
          @click="$emit('open-tab', 'serviceGraph')"
          >{{ targetName }}</OButton
        >
        <span
          v-else
          class="text-text-heading text-base font-semibold wrap-anywhere"
          data-test="incident-fact-target"
          >{{ target ? targetName : t("alerts.incidents.v8.header.notRecorded") }}</span
        >
      </dd>
      <dd v-if="dimensions.length" class="flex max-w-full flex-wrap items-center gap-1">
        <ODimensionChip
          v-for="dimension in shownDimensions"
          :key="dimension.key"
          :dim-key="dimension.key"
          :key-label="dimension.label"
          :value="dimension.value"
          class="max-w-full"
          data-test="incident-fact-dimension"
        />
        <OButton
          v-if="dimensions.length > SHOWN_DIMENSIONS"
          variant="link"
          class="text-xs no-underline! enabled:hover:underline!"
          :aria-expanded="expanded"
          data-test="incident-fact-dimensions-more"
          @click="expanded = !expanded"
          >{{
            expanded
              ? t("alerts.incidents.rcaLight.showLess")
              : t("alerts.incidents.moreDimensions", {
                  count: dimensions.length - SHOWN_DIMENSIONS,
                })
          }}<OTooltip v-if="!expanded" :content="hiddenDimensions" max-width="28rem"
        /></OButton>
      </dd>
    </OverviewFact>

    <OverviewFact
      icon="monitor-heart"
      tone="red"
      :label="t('alerts.incidents.v8.overview.facts.firings')"
      data-test="incident-fact-firings"
    >
      <dd class="text-text-heading text-base font-semibold tabular-nums">
        {{ counts.firings.toLocaleString(locale) }}
      </dd>
      <dd v-if="counts.firings" class="text-text-secondary text-xs tabular-nums">
        {{ firingsNote }}
      </dd>
      <dd v-if="counts.firings">
        <OButton
          variant="link"
          class="text-xs"
          data-test="incident-fact-firings-link"
          @click="$emit('open-tab', 'alertTriggers')"
          >{{ t("alerts.incidents.v8.overview.facts.viewFirings") }}</OButton
        >
      </dd>
    </OverviewFact>

    <OverviewFact
      icon="schedule"
      tone="blue"
      :label="t('alerts.incidents.overview.firstFiring')"
      data-test="incident-overview-step-first"
    >
      <dd>
        <OButton
          v-if="incident.first_alert_at"
          variant="link"
          class="text-start text-base font-semibold whitespace-normal! tabular-nums"
          data-test="incident-fact-first-link"
          @click="$emit('open-tab', 'activity', FIRST_FIRING_ANCHOR)"
          >{{ zonedTime(zone, incident.first_alert_at) }}</OButton
        >
        <span v-else class="text-text-heading text-base font-semibold">{{
          t("alerts.incidents.v8.header.notRecorded")
        }}</span>
      </dd>
      <dd v-if="incident.first_alert_at" class="text-text-secondary text-xs">
        {{ firstNote }}
      </dd>
    </OverviewFact>

    <OverviewFact
      v-if="repeat"
      icon="repeat"
      tone="purple"
      :label="t('alerts.incidents.v8.overview.facts.seenBefore')"
      data-test="incident-fact-seen"
    >
      <dd>
        <router-link
          v-if="repeat.earlier"
          :to="recurringRoute"
          class="text-accent text-base font-semibold hover:underline"
          data-test="incident-fact-seen-link"
          >{{ repeat.times }}</router-link
        >
        <span v-else class="text-text-heading text-base font-semibold">{{ repeat.times }}</span>
      </dd>
      <dd class="text-text-secondary text-xs wrap-anywhere">{{ repeat.note }}</dd>
      <dd v-if="repeat.cause" class="text-text-secondary text-xs wrap-anywhere">
        {{ repeat.cause }}
      </dd>
    </OverviewFact>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useMapIncidentNav } from "@/components/alerts/incidentMap/useMapIncidentNav";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { getIntlLocale } from "@/locales";
import type { IncidentAlert, IncidentWithAlerts } from "@/services/incidents";
import type { FieldAlias } from "@/services/service_streams";
import { raw, useI18nTyped } from "@/types/i18n";
import type { OverviewPeak } from "@/utils/incidents/incidentOverview";
import { incidentTarget } from "@/utils/incidents/incidentTarget";
import {
  incidentAge,
  incidentFiringCounts,
  incidentRangeEnd,
  incidentTime,
  unfoldDuration,
} from "@/utils/incidents/incidentUnfold";
import { FIRST_FIRING_ANCHOR, type OpenTabEmits } from "../types";
import type { ChangeRow } from "./changeEvents";
import { incidentDimensions } from "./dimensions";
import OverviewFact from "./OverviewFact.vue";
import { dayOf, zonedTime } from "./overviewText";

const SHOWN_DIMENSIONS = 2;

const props = defineProps<{
  orgId: string;
  incident: IncidentWithAlerts;
  triggers: IncidentAlert[];
  semanticGroups: FieldAlias[];
  peak: OverviewPeak | null;
  /** The first warning event before the first firing. */
  earliest: ChangeRow | null;
  zone: string;
  /** The page's server clock, microseconds. */
  now: number;
}>();

defineEmits<OpenTabEmits>();

const { t } = useI18nTyped();
const locale = getIntlLocale();
const { mapBuilt } = useMapIncidentNav();
const expanded = ref(false);

const target = computed(() => incidentTarget(props.incident.group_values));
const targetName = computed(() => {
  const shown = target.value;
  if (!shown) return raw("");
  return raw(props.incident.group_values_display?.[shown.key] || shown.name);
});
const dimensions = computed(() =>
  incidentDimensions(t, props.incident.group_values ?? {}, props.triggers, props.semanticGroups),
);
const shownDimensions = computed(() =>
  expanded.value ? dimensions.value : dimensions.value.slice(0, SHOWN_DIMENSIONS),
);

const hiddenDimensions = computed(() =>
  raw(
    dimensions.value
      .slice(SHOWN_DIMENSIONS)
      .map(({ label, value }) => `${label}: ${value}`)
      .join(" · "),
  ),
);

const counts = computed(() => incidentFiringCounts(props.triggers));
const firingsNote = computed(() => {
  const { alerts } = counts.value;
  const from = t("alerts.incidents.v8.overview.facts.fromAlerts", { count: alerts }, alerts);
  if (!props.peak) return from;
  // The first bar starts on a round time before the first firing.
  const start = Math.max(props.peak.at, props.incident.first_alert_at);
  const end = props.peak.at + props.peak.bucketUs;
  const time = `${incidentTime(props.zone, start)} → ${incidentRangeEnd(props.zone, start, end)}`;
  return raw(`${from} · ${t("alerts.incidents.v8.overview.facts.busiest", { time })}`);
});

const firstNote = computed(() => {
  const first = props.incident.first_alert_at;
  return props.earliest
    ? t("alerts.incidents.v8.overview.facts.afterEvent", {
        duration: unfoldDuration(t, first - props.earliest.at),
        reason: props.earliest.badge,
      })
    : raw(incidentAge(first, props.now));
});

const repeat = computed(() => {
  const found = props.incident.repeat;
  if (!found) return null;
  const earlier = Math.max(0, found.position - 1);
  const date = dayOf(props.zone, found.since);
  const note = () => {
    if (!earlier) return t("alerts.incidents.v8.overview.facts.checkedSince", { date });
    return target.value
      ? t("alerts.incidents.v8.overview.facts.sameAlertOn", { target: targetName.value, date })
      : t("alerts.incidents.v8.overview.facts.sameAlert", { date });
  };
  // The server sends the group's newest cause, which a later incident may have recorded.
  const last = found.last_cause;
  const cause = earlier && last && last.at <= props.incident.created_at ? last.cause : null;
  return {
    earlier,
    times: t("alerts.incidents.v8.overview.facts.times", { count: earlier }, earlier),
    note: note(),
    cause: cause
      ? t("alerts.incidents.v8.overview.facts.lastCause", { cause: t(`oncall.cause_${cause}`) })
      : null,
  };
});
const recurringRoute = computed(() => ({
  name: "incidentList",
  query: { org_identifier: props.orgId, view: "recurring" },
}));
</script>
