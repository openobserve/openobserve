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
  <div class="flex min-h-0 flex-1 gap-3 max-md:flex-col" data-test="incident-map">
    <div class="flex min-h-0 min-w-0 flex-1 flex-col gap-2 max-md:min-h-[70vh]">
      <div v-if="notices.length" class="flex flex-wrap gap-2">
        <OInlineNotice
          v-for="notice in notices"
          :key="notice.key"
          :text="notice.text"
          :data-test="`incident-map-notice-${notice.key}`"
        />
      </div>
      <!-- Graph view only: tree view draws a spanning tree, which drops silent edges and link arrows. -->
      <ServiceGraph
        ref="graphRef"
        class="min-h-0 flex-1"
        viz-type="graph"
        layout-type="layered"
        stream-filter="all"
        hide-stream-selector
        incidents
        :around-incidents="!subject"
        :around="subject?.around ?? []"
        :time-range="timeRange"
        :focus-node="focusNode"
        @incidents-loaded="overlay = $event"
        @open-incident="openIncident"
      />
    </div>
    <IncidentMapNotOnGraph
      v-if="!subject"
      class="w-72 shrink-0 max-md:w-auto"
      :items="overlay?.not_on_graph ?? []"
      @open-incident="openIncident"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, ref, shallowRef } from "vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import IncidentMapNotOnGraph from "./IncidentMapNotOnGraph.vue";
import { useMapIncidentNav } from "./useMapIncidentNav";
import type { IncidentOverlay, MapIncident } from "@/utils/incidents/incidentMap";

const props = withDefaults(
  defineProps<{
    /** Microseconds, as the service graph reads it. */
    timeRange: { startTime: number; endTime: number };
    /** The incident to centre on, from the page's `incident=` query. */
    focusIncidentId?: string | null;
    /** The incident whose Service map tab this is, and the services its view is limited to. */
    subject?: { incident: MapIncident; around: string[] } | null;
  }>(),
  { focusIncidentId: null, subject: null },
);

const ServiceGraph = defineAsyncComponent(() => import("@/plugins/traces/ServiceGraph.vue"));

const { t } = useI18nTyped();
const { openIncident } = useMapIncidentNav();

const graphRef = ref<{ refresh?: () => Promise<void> } | null>(null);
const overlay = shallowRef<IncidentOverlay | null>(null);

const focusNode = computed(() => {
  if (props.subject) return props.subject.incident.service ?? null;
  const placed = overlay.value?.incidents.find((i) => i.id === props.focusIncidentId);
  return placed?.service ?? null;
});

const notices = computed<{ key: string; text: I18nText }[]>(() => {
  const out: { key: string; text: I18nText }[] = [];
  const more = overlay.value?.more ?? 0;
  if (more > 0)
    out.push({ key: "more", text: t("alerts.incidents.map.more", { count: more }, more) });
  const subject = props.subject?.incident;
  const unplaced = subject && overlay.value?.not_on_graph.find((n) => n.incident.id === subject.id);
  if (unplaced) {
    out.push({
      key: "not-on-graph",
      text:
        unplaced.reason === "no_service"
          ? t("alerts.incidents.map.reason.noService")
          : t("alerts.incidents.map.reason.notInGraph"),
    });
  }
  return out;
});

defineExpose({ refresh: () => graphRef.value?.refresh?.() });
</script>
