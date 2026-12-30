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
  <section class="px-page-edge flex flex-col gap-2 pb-3" data-test="incident-map-node-incidents">
    <h3 class="text-text-heading text-sm font-semibold">
      {{ t("alerts.incidents.map.nodeIncidents") }}
    </h3>
    <OEmptyState
      v-if="!incidents.length"
      size="compact"
      hide-action
      :description="t('alerts.incidents.map.nodeIncidentsEmpty')"
      data-test="incident-map-node-incidents-empty"
    />
    <div
      v-for="(incident, index) in incidents"
      :key="incident.id"
      class="border-border-default rounded-default flex flex-col gap-2 border p-3"
      :data-test="`incident-map-node-incidents-${incident.id}`"
    >
      <div class="flex min-w-0 items-center gap-2">
        <OTag type="severity" :value="incident.severity" />
        <OButton
          variant="link"
          class="min-w-0 text-xs no-underline! enabled:hover:underline!"
          :data-test="`incident-map-node-incidents-open-${incident.id}`"
          @click="emit('open-incident', incident)"
        >
          <OTruncatedText>{{ incidentTitle(t, incident) }}</OTruncatedText>
        </OButton>
        <OTag type="incidentStatus" :value="incident.status" class="ms-auto shrink-0" />
      </div>
      <IncidentMapNodeFacts v-if="index < MAX_FACTS" :incident="incident" />
      <IncidentLinkList
        v-if="relatedOf(incident.id).length"
        :items="relatedOf(incident.id)"
        @open="emit('open-incident', $event)"
      />
      <p v-else class="text-text-secondary text-xs">
        {{ t("alerts.incidents.map.noLinks") }}
      </p>
      <OButton
        v-if="incident.id !== openId"
        variant="primary"
        size="sm"
        class="self-start"
        :data-test="`incident-map-node-incidents-go-${incident.id}`"
        @click="emit('open-incident', incident)"
        >{{ t("alerts.incidents.v8.map.openIncident") }}</OButton
      >
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useRoute } from "vue-router";
import { useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import IncidentLinkList from "./IncidentLinkList.vue";
import IncidentMapNodeFacts from "./IncidentMapNodeFacts.vue";
import {
  incidentsOnNode,
  incidentTitle,
  linksOfIncident,
  type IncidentOverlay,
  type MapIncident,
} from "@/utils/incidents/incidentMap";

const props = defineProps<{
  overlay: IncidentOverlay;
  node: { id: string; label?: string | null; name?: string | null } | null;
}>();
const emit = defineEmits<{ (e: "open-incident", incident: MapIncident): void }>();

const { t } = useI18nTyped();
const route = useRoute();

/** Each set of facts is a read of its own, so a busy service asks for the first few only. */
const MAX_FACTS = 5;
/** On an incident's Service map this is the page's own incident, which needs no way to open it. */
const openId = computed(() => (route?.name === "incidentDetail" ? route.params.id : undefined));

const incidents = computed(() => (props.node ? incidentsOnNode(props.overlay, props.node) : []));
const relatedOf = (id: string) => linksOfIncident(props.overlay, id);
</script>
