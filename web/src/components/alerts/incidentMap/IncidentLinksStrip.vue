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
  <OCard
    v-if="links.length"
    variant="glass"
    class="shrink-0 gap-2 px-4 py-3"
    data-test="incident-links-strip"
  >
    <div class="flex items-center gap-2">
      <h3 class="text-text-heading text-sm font-semibold">
        {{ t("alerts.incidents.map.linkedIncidents") }}
      </h3>
      <OButton
        v-if="mapBuilt && !tracesLocked"
        variant="ghost-primary"
        size="xs"
        icon-left="graph-1"
        class="ms-auto"
        data-test="incident-links-strip-open-map"
        @click="openMap(incident)"
        >{{ t("alerts.incidents.map.viewOnMap") }}</OButton
      >
    </div>
    <IncidentLinkList :items="links" @open="openIncident" />
  </OCard>
</template>

<script setup lang="ts">
import { useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import IncidentLinkList from "./IncidentLinkList.vue";
import { useMapIncidentNav } from "./useMapIncidentNav";
import { useLicenseLock } from "@/composables/useFeatureLock";
import type { RelatedIncident } from "@/utils/incidents/incidentMap";

defineProps<{
  incident: { id: string; status: string; first_alert_at: number };
  /** The detail response's `links`; absent when the viewer may not list incidents. */
  links: RelatedIncident[];
}>();

const { t } = useI18nTyped();
const { openIncident, openMap, mapBuilt } = useMapIncidentNav();
// The map reads the service graph, which is licensed with Traces.
const { locked: tracesLocked } = useLicenseLock("traces");
</script>
