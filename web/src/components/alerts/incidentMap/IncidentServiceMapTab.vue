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
  <OContent
    v-if="!subject.service"
    as="p"
    class="text-text-secondary pt-2 text-sm"
    data-test="incident-service-map-no-service"
  >
    {{ t("alerts.incidents.map.reason.tabNoService") }}
  </OContent>
  <div v-else class="flex min-h-0 flex-1 flex-col gap-2" data-test="incident-service-map">
    <OContent class="flex shrink-0 flex-wrap items-center justify-end gap-2 pt-2">
      <DateTime
        auto-apply
        menu-align="end"
        :default-type="resolved ? 'absolute' : 'relative'"
        :default-absolute-time="defaultWindow"
        default-relative-time="15m"
        data-test="incident-service-map-date-time"
        class="h-8"
        @on:date-change="onDateChange"
      />
      <ORefreshButton
        layout="inline"
        variant="outline"
        :last-run-at="lastRunAt"
        data-test="incident-service-map-refresh"
        @click="refresh"
      />
      <OButton
        variant="outline"
        size="sm"
        icon-left="graph-1"
        data-test="incident-service-map-open-map"
        @click="openMap(subject)"
        >{{ t("alerts.incidents.map.viewOnMap") }}</OButton
      >
    </OContent>
    <IncidentMap
      ref="mapRef"
      :time-range="timeRange"
      :subject="{ incident: subject, around }"
      @loaded="lastRunAt = Date.now()"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18nTyped } from "@/types/i18n";
import DateTime from "@/components/DateTime.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OContent from "@/lib/core/Content/OContent.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import { getConsumableRelativeTime } from "@/utils/date";
import IncidentMap from "./IncidentMap.vue";
import { useMapIncidentNav } from "./useMapIncidentNav";
import {
  aroundServices,
  incidentMapWindow,
  mapIncidentOf,
  type IncidentRecord,
  type RelatedIncident,
} from "@/utils/incidents/incidentMap";

const props = defineProps<{ incident: IncidentRecord & { links?: RelatedIncident[] } }>();

const { t } = useI18nTyped();
const { openMap } = useMapIncidentNav();

const subject = computed(() => mapIncidentOf(props.incident));
const around = computed(() => aroundServices(subject.value.service, props.incident.links ?? []));
const resolved = computed(() => props.incident.status === "resolved");
const defaultWindow = computed(() => incidentMapWindow(props.incident, Date.now() * 1000));
const timeRange = ref(defaultWindow.value);
const mapRef = ref<InstanceType<typeof IncidentMap> | null>(null);
const lastRunAt = ref<number | null>(null);

// The picker's relative period, kept so a refresh can move "last 15 minutes" up to now.
const relativePeriod = ref<string | null>(resolved.value ? null : "15m");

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
