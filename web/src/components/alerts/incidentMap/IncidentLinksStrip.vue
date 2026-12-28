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
  <OverviewCard
    v-if="links.length"
    :title="t('alerts.incidents.map.linkedIncidents')"
    data-test="incident-links-strip"
  >
    <template #title-extra>
      <OButton
        v-if="mapBuilt"
        variant="ghost-primary"
        size="xs"
        icon-left="graph-1"
        class="ms-auto"
        data-test="incident-links-strip-open-map"
        @click="openMap(incident)"
        >{{ t("alerts.incidents.map.viewOnMap") }}</OButton
      >
    </template>
    <IncidentLinkList :items="links" @open="openIncident" />
  </OverviewCard>
</template>

<script setup lang="ts">
import { useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OverviewCard from "../incidentDetail/overview/OverviewCard.vue";
import IncidentLinkList from "./IncidentLinkList.vue";
import { useMapIncidentNav } from "./useMapIncidentNav";
import type { RelatedIncident } from "@/utils/incidents/incidentMap";

defineProps<{
  incident: { id: string; status: string; first_alert_at: number };
  /** The detail response's `links`; absent when the viewer may not list incidents. */
  links: RelatedIncident[];
}>();

const { t } = useI18nTyped();
const { openIncident, openMap, mapBuilt } = useMapIncidentNav();
</script>
