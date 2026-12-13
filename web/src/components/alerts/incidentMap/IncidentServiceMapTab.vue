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
    v-if="!subject.service"
    class="px-page-edge flex min-h-0 flex-1 flex-col pt-2"
    data-test="incident-service-map-no-service"
  >
    <IncidentMapNotOnGraph
      class="max-w-md"
      :items="[{ incident: subject, reason: 'no_service' }]"
      @open-incident="openIncident"
    />
  </div>
  <div v-else class="flex min-h-0 flex-1 flex-col gap-2" data-test="incident-service-map">
    <div class="px-page-edge flex shrink-0 flex-wrap items-center justify-end gap-2 pt-2">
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
      <OButton
        variant="outline"
        size="sm"
        icon-left="graph-1"
        data-test="incident-service-map-open-map"
        @click="openMap(subject.id)"
        >{{ t("alerts.incidents.map.viewOnMap") }}</OButton
      >
    </div>
    <IncidentMap :time-range="timeRange" :subject="{ incident: subject, around }" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18nTyped } from "@/types/i18n";
import DateTime from "@/components/DateTime.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import IncidentMap from "./IncidentMap.vue";
import IncidentMapNotOnGraph from "./IncidentMapNotOnGraph.vue";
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
const { openIncident, openMap } = useMapIncidentNav();

const subject = computed(() => mapIncidentOf(props.incident));
const around = computed(() => aroundServices(subject.value.service, props.incident.links ?? []));
const resolved = computed(() => props.incident.status === "resolved");
const defaultWindow = computed(() => incidentMapWindow(props.incident, Date.now() * 1000));
const timeRange = ref(defaultWindow.value);

const onDateChange = (value: { startTime?: number; endTime?: number }) => {
  if (value?.startTime && value?.endTime) {
    timeRange.value = { startTime: value.startTime, endTime: value.endTime };
  }
};
</script>
