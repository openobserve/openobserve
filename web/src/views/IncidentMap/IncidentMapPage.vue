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
  <OPageLayout
    :title="t('menu.incidentMap')"
    :subtitle="t('alerts.incidents.map.subtitle')"
    icon="graph-1"
    pad-y
    tabs-below
    data-test="incident-map-page"
  >
    <template #header-tabs>
      <IncidentSectionTabs />
    </template>
    <template #actions>
      <DateTime
        auto-apply
        menu-align="end"
        :key="windowKey"
        :default-type="linkedWindow ? 'absolute' : 'relative'"
        :default-absolute-time="linkedWindow ?? undefined"
        default-relative-time="15m"
        data-test="incident-map-page-date-time"
        class="h-8"
        @on:date-change="onDateChange"
      />
    </template>
    <template #actions-overflow>
      <ORefreshButton
        layout="inline"
        variant="outline"
        :last-run-at="lastRunAt"
        data-test="incident-map-page-refresh"
        @click="refresh"
      />
    </template>
    <IncidentMap
      ref="mapRef"
      :time-range="timeRange"
      :focus-incident-id="focusIncidentId"
      @loaded="lastRunAt = Date.now()"
    />
  </OPageLayout>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { useI18nTyped } from "@/types/i18n";
import DateTime from "@/components/DateTime.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import IncidentMap from "@/components/alerts/incidentMap/IncidentMap.vue";
import IncidentSectionTabs from "@/components/alerts/incidentList/IncidentSectionTabs.vue";
import { recentMapWindow } from "@/utils/incidents/incidentMap";
import { getConsumableRelativeTime } from "@/utils/date";

defineOptions({ name: "IncidentMapPage" });

const { t } = useI18nTyped();
const route = useRoute();

const mapRef = ref<InstanceType<typeof IncidentMap> | null>(null);
// A deep link carries the incident's own window, in microseconds; without one the map opens on now.
const linkedWindow = computed(() => {
  const { from, to } = route.query;
  const startTime = typeof from === "string" ? Number(from) : NaN;
  const endTime = typeof to === "string" ? Number(to) : NaN;
  return startTime > 0 && endTime > startTime ? { startTime, endTime } : null;
});
const timeRange = ref(linkedWindow.value ?? recentMapWindow(Date.now() * 1000));
// Set by the first successful load, so a slow or failed one never reads "updated just now".
const lastRunAt = ref<number | null>(null);

const focusIncidentId = computed(() => {
  const value = route.query.incident;
  return typeof value === "string" && value ? value : null;
});

// The picker's relative period, kept so a refresh can move "last 15 minutes" up to now.
const relativePeriod = ref<string | null>(linkedWindow.value ? null : "15m");

// A link to another incident on this route changes the window too; the picker only reads its
// default on mount, so it is keyed on the window to follow.
const windowKey = computed(() =>
  linkedWindow.value ? `${linkedWindow.value.startTime}:${linkedWindow.value.endTime}` : "recent",
);
watch(windowKey, () => {
  timeRange.value = linkedWindow.value ?? recentMapWindow(Date.now() * 1000);
  relativePeriod.value = linkedWindow.value ? null : "15m";
});

const onDateChange = (value: {
  startTime?: number;
  endTime?: number;
  valueType?: string;
  relativeTimePeriod?: string | null;
}) => {
  if (value?.startTime && value?.endTime) {
    timeRange.value = { startTime: value.startTime, endTime: value.endTime };
    relativePeriod.value =
      value.valueType === "relative" ? (value.relativeTimePeriod ?? null) : null;
  }
};

const refresh = async () => {
  const anchored = relativePeriod.value ? getConsumableRelativeTime(relativePeriod.value) : null;
  if (anchored) timeRange.value = anchored;
  await mapRef.value?.refresh();
};
</script>
