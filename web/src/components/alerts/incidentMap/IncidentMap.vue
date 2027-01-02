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
    class="flex min-h-0 flex-1 gap-3 max-lg:flex-col max-lg:overflow-y-auto"
    data-test="incident-map"
  >
    <div class="flex min-h-0 min-w-0 flex-1 flex-col gap-2 max-lg:min-h-[70vh]">
      <IncidentMapGuide v-if="!subject && overlay" :count="windowCount" />
      <div v-if="notices.length" class="flex flex-wrap gap-2">
        <OInlineNotice
          v-for="notice in notices"
          :key="notice.key"
          :text="notice.text"
          :data-test="`incident-map-notice-${notice.key}`"
        />
      </div>
      <OEmptyState
        v-if="forbidden"
        preset="no-access"
        size="hero"
        hide-action
        :description="t('alerts.incidents.map.forbidden')"
        data-test="incident-map-forbidden"
      />
      <div v-else-if="unplaced" class="flex flex-col items-start gap-2 pt-2">
        <p
          class="text-text-secondary px-page-edge text-sm"
          :data-test="`incident-map-unplaced-${unplaced.reason}`"
        >
          {{ unplacedText }}
        </p>
      </div>
      <!-- Kept mounted behind a reason, so a new window or a refresh still reads the graph. -->
      <div v-show="!forbidden && !unplaced" class="flex min-h-0 flex-1 flex-col">
        <ServiceGraph
          ref="graphRef"
          viz-type="graph"
          layout-type="layered"
          stream-filter="all"
          hide-stream-selector
          incidents
          :around-incidents="!subject"
          :around="subject?.around ?? NO_SERVICES"
          :subject="subject?.incident.id ?? null"
          :time-range="timeRange"
          :focus-node="focusNode"
          @incidents-loaded="onLoaded"
          @load-failed="onLoadFailed"
          @open-incident="openIncident"
        >
          <template #empty>
            <OEmptyState
              preset="no-service-graph"
              size="hero"
              :hide-action="!subject || !!unplaced"
              :title="emptyCopy.title"
              :description="emptyCopy.description"
              :action-label="subject ? t('alerts.incidents.v8.map.setUpTraces') : undefined"
              action-id="set-up-traces"
              data-test="incident-map-empty"
              @action="openTraceSetup"
            />
          </template>
        </ServiceGraph>
      </div>
    </div>
    <div
      v-if="!subject"
      class="flex min-h-0 w-72 shrink-0 flex-col gap-3 max-lg:w-auto"
      data-test="incident-map-aside"
    >
      <IncidentMapOnGraph
        class="shrink-0 max-lg:max-h-[40vh] lg:max-h-3/5"
        :items="overlay?.incidents ?? null"
        :is-shown="selection.isShown"
        @select="selection.select"
      />
      <IncidentMapNotOnGraph
        class="w-72 max-lg:max-h-[40vh] max-lg:w-auto lg:flex-1"
        :items="overlay?.not_on_graph ?? null"
        @open-incident="openIncident"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, ref, shallowRef, watch } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import IncidentMapGuide from "./IncidentMapGuide.vue";
import IncidentMapNotOnGraph from "./IncidentMapNotOnGraph.vue";
import IncidentMapOnGraph from "./IncidentMapOnGraph.vue";
import { useMapIncidentNav } from "./useMapIncidentNav";
import { useMapSelection } from "./useMapSelection";
import {
  focusTarget,
  placedFocus,
  type IncidentOverlay,
  type MapIncident,
} from "@/utils/incidents/incidentMap";
import type { NeighbourhoodStatus, TopologyMeta } from "@/utils/traces/serviceGraphTopology";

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

// One identity, so a re-render never hands the graph a new `around` and reloads it.
const NO_SERVICES: string[] = [];

const ServiceGraph = defineAsyncComponent(() => import("@/plugins/traces/ServiceGraph.vue"));

const { t } = useI18nTyped();
const { openIncident, openTraceSetup } = useMapIncidentNav();

const graphRef = ref<{ refresh?: () => Promise<void> } | null>(null);
const overlay = shallowRef<IncidentOverlay | null>(null);

const emit = defineEmits<{ (e: "loaded"): void }>();

const forbidden = ref(false);
const neighbourhood = ref<NeighbourhoodStatus>();
const degraded = ref(false);

const onLoaded = (value: IncidentOverlay | null, meta?: TopologyMeta) => {
  overlay.value = value;
  neighbourhood.value = meta?.neighbourhood;
  degraded.value = !!meta?.degraded?.length;
  forbidden.value = false;
  emit("loaded");
};

// A failed read leaves no overlay, so an earlier reason cannot hide the error state.
const onLoadFailed = (status?: number) => {
  overlay.value = null;
  neighbourhood.value = undefined;
  degraded.value = false;
  forbidden.value = status === 403;
};

const selection = useMapSelection(() => focusNode.value);
// A new link names a new incident, which an earlier pick from the list must not hide.
watch(() => props.focusIncidentId, selection.reset);

const focusNode = computed((): string | null => {
  if (props.subject) return focusTarget(overlay.value, props.subject.incident);
  if (selection.picked.value) return selection.picked.value;
  const placed = overlay.value?.incidents.find((i) => i.id === props.focusIncidentId);
  return placed ? placedFocus(placed) : null;
});

const windowCount = computed(() => {
  const read = overlay.value;
  return read ? read.incidents.length + read.not_on_graph.length + read.more : 0;
});

// The Service map tab shows the reason an incident is not drawn instead of a graph.
const unplaced = computed(() => {
  const subject = props.subject?.incident;
  return subject
    ? overlay.value?.not_on_graph.find((n) => n.incident.id === subject.id)
    : undefined;
});

const unplacedText = computed(() => {
  const item = unplaced.value;
  if (!item) return null;
  if (item.reason === "no_service") return t("alerts.incidents.map.reason.tabNoService");
  if (item.reason === "not_drawn") return t("alerts.incidents.map.reason.tabNotDrawn");
  return t("alerts.incidents.map.reason.tabNotInGraph", { service: raw(item.incident.service) });
});

// A window whose incidents are all listed beside the map, with none drawn, is not an empty window.
const emptyCopy = computed(() => {
  if (props.subject) {
    const { service } = props.subject.incident;
    return {
      title: t("alerts.incidents.map.emptyTabTitle"),
      description: service
        ? t("alerts.incidents.v8.map.emptyService", { service: raw(service) })
        : t("alerts.incidents.v8.map.emptyNoService"),
    };
  }
  return overlay.value?.not_on_graph.length
    ? {
        title: t("alerts.incidents.map.emptyNoneOnGraphTitle"),
        description: t("alerts.incidents.map.emptyNoneOnGraphDescription"),
      }
    : {
        title: t("alerts.incidents.map.emptyTitle"),
        description: t("alerts.incidents.map.emptyDescription"),
      };
});

const notices = computed<{ key: string; text: I18nText }[]>(() => {
  const list: { key: string; text: I18nText }[] = [];
  const more = overlay.value?.more ?? 0;
  if (more > 0) {
    list.push({ key: "more", text: t("alerts.incidents.map.more", { count: more }, more) });
  }
  // Any status but ok returns the live graph alone, so quiet neighbours are missing from it.
  if (neighbourhood.value && neighbourhood.value !== "ok") {
    list.push({ key: "neighbourhood", text: t("alerts.incidents.map.neighbourhoodMissing") });
  }
  if (degraded.value) list.push({ key: "degraded", text: t("alerts.incidents.map.degraded") });
  return list;
});

// The tick lets a window the parent re-anchored in the same call reach the graph, which then reads it once.
defineExpose({
  refresh: async () => {
    await nextTick();
    await graphRef.value?.refresh?.();
  },
});
</script>
