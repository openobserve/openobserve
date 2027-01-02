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

<!-- The incident's ID, its peak and its times. -->
<template>
  <OverviewCard
    :title="t('alerts.incidents.v8.overview.details.title')"
    data-test="incident-overview-timeline"
  >
    <dl class="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] items-baseline gap-x-3 gap-y-2">
      <dt class="text-text-secondary text-xs">{{ t("alerts.incidents.incidentId") }}</dt>
      <dd class="flex min-w-0 items-center gap-1">
        <OTruncatedText class="text-text-body font-mono text-xs" data-test="incident-overview-id">{{
          incident.id
        }}</OTruncatedText>
        <OButton
          variant="ghost"
          size="icon-xs-sq"
          icon-left="content-copy"
          :aria-label="t('alerts.incidents.overview.copyId')"
          data-test="incident-overview-copy-id"
          @click="
            copyToClipboard(incident.id, t, {
              successMessage: t('alerts.incidents.v8.header.idCopied'),
            })
          "
          ><OTooltip :content="t('alerts.incidents.overview.copyId')"
        /></OButton>
      </dd>
      <template v-for="row in rows" :key="row.key">
        <dt class="text-text-secondary text-xs">{{ row.label }}</dt>
        <dd
          class="text-text-body min-w-0 text-sm tabular-nums"
          :data-test="`incident-overview-${row.key}`"
        >
          {{ row.value }}
        </dd>
      </template>
    </dl>
  </OverviewCard>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { getIntlLocale } from "@/locales";
import type { IncidentAlert, IncidentWithAlerts } from "@/services/incidents";
import { raw, useI18nTyped } from "@/types/i18n";
import { copyToClipboard } from "@/utils/clipboard";
import { firingRate, incidentMoment, type OverviewPeak } from "@/utils/incidents/incidentOverview";
import {
  incidentAge,
  incidentFiringCounts,
  incidentTime,
  unfoldDuration,
} from "@/utils/incidents/incidentUnfold";
import OverviewCard from "./OverviewCard.vue";

const props = defineProps<{
  incident: IncidentWithAlerts;
  triggers: IncidentAlert[];
  peak: OverviewPeak | null;
  zone: string;
  /** The page's server clock, microseconds. */
  now: number;
}>();

const { t } = useI18nTyped();

const momentOf = (us: number | undefined) =>
  us ? incidentMoment(t, props.zone, us, props.now) : t("alerts.incidents.v8.header.notRecorded");

const peakRow = () => {
  if (!props.peak) return [];
  const { at, count, bucketUs } = props.peak;
  // The first bar starts on a round time before the first firing; never show a peak earlier than it.
  const from = Math.max(at, props.incident.first_alert_at ?? 0);
  const window = t(
    "alerts.incidents.overview.peakWindow",
    { count, window: unfoldDuration(t, bucketUs), age: incidentAge(from, props.now) },
    count,
  );
  return [
    {
      key: "step-peak",
      label: t("alerts.incidents.overview.peak"),
      value: raw(`${incidentTime(props.zone, from)} · ${window}`),
    },
  ];
};

const activeFor = () => {
  const { first_alert_at: first, last_alert_at: last, status, resolved_at } = props.incident;
  // An open incident stays active until it resolves, however long ago it last fired.
  const end = status === "resolved" ? (resolved_at ?? last) : props.now;
  const duration = unfoldDuration(t, first && end ? end - first : 0);
  const { firings } = incidentFiringCounts(props.triggers);
  const rate = firingRate(t, firings, first && last ? last - first : 0, getIntlLocale());
  return rate ? t("alerts.incidents.overview.activeForRate", { duration, rate }) : duration;
};

const rows = computed(() => [
  ...peakRow(),
  {
    key: "step-latest",
    label: t("alerts.incidents.overview.latestFiring"),
    value: momentOf(props.incident.last_alert_at),
  },
  {
    key: "fact-active",
    label: t("alerts.incidents.overview.activeFor"),
    value: activeFor(),
  },
  {
    key: "fact-updated",
    label: t("alerts.incidents.overview.lastUpdate"),
    value: momentOf(props.incident.updated_at),
  },
]);
</script>
