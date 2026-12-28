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
  <div
    class="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1"
    data-test="incident-header-facts"
  >
    <span class="leading-5 whitespace-nowrap">{{ t("alerts.incidents.incident") }}</span>
    <span
      v-for="fact in facts"
      :key="fact.id"
      class="bg-surface-subtle rounded-default inline-flex max-w-72 items-center gap-1 px-1.5 text-xs leading-5 whitespace-nowrap"
      :data-test="`incident-header-fact-${fact.id}`"
    >
      <span class="text-text-secondary shrink-0">{{ fact.label }}</span>
      <OTruncatedText class="text-text-body font-semibold tabular-nums">{{
        fact.value
      }}</OTruncatedText>
    </span>

    <OSkeleton
      v-if="live.chip === 'loading'"
      animation="none"
      class="h-5 w-36 rounded-full"
      :aria-label="t('common.loading')"
    />
    <span
      v-else-if="live.chip"
      class="inline-flex cursor-default"
      data-test="incident-detail-live-chip"
    >
      <OTag
        :variant="live.chip.firing ? 'warning-soft' : 'default-soft'"
        :dot="live.chip.firing"
        size="sm"
        class="h-5"
        :label="live.chip.label"
      />
      <OTooltip v-if="live.chip.tooltip" :content="live.chip.tooltip" />
    </span>
    <span
      v-if="triggers.length"
      class="leading-5 whitespace-nowrap tabular-nums"
      data-test="incident-detail-firings-chip"
      >{{ firings }}</span
    >
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "vuex";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { getIntlLocale } from "@/locales";
import type { IncidentAlert, IncidentWithAlerts } from "@/services/incidents";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { ackShortName } from "@/utils/alerts/ackState";
import { SYSTEM_ACTOR } from "@/utils/downtimes/quickMute";
import { incidentCluster } from "@/utils/incidents/incidentTarget";
import {
  incidentAge,
  incidentFiringCounts,
  incidentTime,
  unfoldDuration,
} from "@/utils/incidents/incidentUnfold";
import type { IncidentLiveView } from "../composables/useIncidentLive";

interface Fact {
  id: string;
  label: I18nText;
  value: I18nText;
}

const props = defineProps<{
  incident: IncidentWithAlerts;
  triggers: IncidentAlert[];
  live: IncidentLiveView;
}>();

const { t } = useI18nTyped();
const store = useStore();

const nameOf = (email: string) =>
  email === store.state.userInfo?.email ? t("oncall.onCallYou") : raw(ackShortName(email));

const openFacts = (): Fact[] => {
  const { incident, live } = props;
  const facts: Fact[] = [
    {
      id: "open-for",
      label: t("oncall.statOpenFor"),
      value: unfoldDuration(t, live.now - incident.first_alert_at),
    },
    {
      id: "last-firing",
      label: t("alerts.incidents.v8.header.factLastFiring"),
      value: raw(incidentAge(incident.last_alert_at, live.now)),
    },
  ];
  if (incident.acknowledged_by)
    facts.push({
      id: "acknowledged-by",
      label: t("alerts.incidents.acknowledgedBy"),
      value: nameOf(incident.acknowledged_by),
    });
  return facts;
};

const resolvedText = (at: number): I18nText => {
  const time = incidentTime(props.live.zone, at);
  const by = props.incident.resolved_by;
  if (!by) return raw(time);
  if (by === SYSTEM_ACTOR) return t("alerts.incidents.v8.header.resolvedAutomatically", { time });
  if (by === store.state.userInfo?.email)
    return t("alerts.incidents.v8.header.resolvedByYou", { time });
  return t("alerts.incidents.v8.header.resolvedByPerson", { who: ackShortName(by), time });
};

const resolvedFacts = (): Fact[] => {
  const { resolved_at: at, resolved_by: by, resolve_cause: cause } = props.incident;
  const facts: Fact[] = [
    {
      id: "resolved",
      label: t("alerts.incidents.statusResolved"),
      value: at ? resolvedText(at) : t("alerts.incidents.v8.header.notRecorded"),
    },
  ];
  // Nobody was asked for a cause when it closed on its own.
  if (cause || by !== SYSTEM_ACTOR)
    facts.push({
      id: "cause",
      label: t("oncall.resolveCause"),
      value: cause ? t(`oncall.cause_${cause}`) : t("alerts.incidents.v8.header.notRecorded"),
    });
  return facts;
};

const facts = computed<Fact[]>(() => {
  const cluster = incidentCluster(props.incident.group_values);
  return [
    ...(cluster
      ? [
          {
            id: "cluster",
            label: t("alerts.incidents.v8.header.factCluster"),
            value: raw(cluster),
          },
        ]
      : []),
    ...(props.incident.status === "resolved" ? resolvedFacts() : openFacts()),
  ];
});

// Firings, not trigger rows: one evaluation can write several rows.
const firings = computed(() => {
  const counts = incidentFiringCounts(props.triggers);
  const locale = getIntlLocale();
  return t("alerts.incidents.firingsAlerts", {
    firings: t(
      "alerts.incidents.unfold.firings",
      { count: counts.firings.toLocaleString(locale) },
      counts.firings,
    ),
    alerts: t(
      "alerts.incidents.unfold.alerts",
      { count: counts.alerts.toLocaleString(locale) },
      counts.alerts,
    ),
  });
});
</script>
