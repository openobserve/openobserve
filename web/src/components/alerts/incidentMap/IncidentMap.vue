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
          {{
            unplaced.reason === "no_service"
              ? t("alerts.incidents.map.reason.tabNoService")
              : t("alerts.incidents.map.reason.tabNotInGraph", {
                  service: raw(unplaced.incident.service),
                })
          }}
        </p>
        <OInlineNotice
          v-if="rememberedStatus"
          class="mx-page-edge"
          wrap
          :text="t(`traces.serviceGraph.noteRemembered.${rememberedStatus}`)"
          :data-test="`incident-map-remembered-${rememberedStatus}`"
        />
      </div>
      <!-- Kept mounted behind a reason, so a new window or a refresh still reads the graph. -->
      <div v-show="!forbidden && !unplaced" class="flex min-h-0 flex-1 flex-col">
        <!-- Graph view only: tree view draws a spanning tree, which drops silent edges and link arrows. -->
        <ServiceGraph
          ref="graphRef"
          viz-type="graph"
          layout-type="layered"
          stream-filter="all"
          hide-stream-selector
          incidents
          :around-incidents="!subject"
          :around="subject?.around ?? NO_SERVICES"
          :time-range="timeRange"
          :focus-node="focusNode"
          :fit-all="!!subject"
          @incidents-loaded="onLoaded"
          @load-failed="onLoadFailed"
          @open-incident="openIncident"
        >
          <template #empty>
            <OEmptyState
              preset="no-service-graph"
              size="hero"
              hide-action
              :title="emptyCopy.title"
              :description="emptyCopy.description"
              data-test="incident-map-empty"
            />
          </template>
        </ServiceGraph>
      </div>
    </div>
    <IncidentMapNotOnGraph
      v-if="!subject"
      class="w-72 shrink-0 max-lg:max-h-[40vh] max-lg:w-auto"
      :items="overlay?.not_on_graph ?? null"
      @open-incident="openIncident"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, ref, shallowRef } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import IncidentMapNotOnGraph from "./IncidentMapNotOnGraph.vue";
import { useMapIncidentNav } from "./useMapIncidentNav";
import type { IncidentOverlay, MapIncident } from "@/utils/incidents/incidentMap";
import {
  topologyNotes,
  type RememberedStatus,
  type TopologyMeta,
} from "@/utils/traces/serviceGraphTopology";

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
const { openIncident } = useMapIncidentNav();

const graphRef = ref<{ refresh?: () => Promise<void> } | null>(null);
const overlay = shallowRef<IncidentOverlay | null>(null);

const emit = defineEmits<{ (e: "loaded"): void }>();

const forbidden = ref(false);
const remembered = ref<RememberedStatus>();

// The graph's own note is hidden behind a reason, so the reason repeats it when the history read fell short.
const rememberedStatus = computed(
  () =>
    topologyNotes({ remembered: remembered.value }).flatMap((n) =>
      n.kind === "remembered" ? [n.status] : [],
    )[0],
);

const onLoaded = (value: IncidentOverlay | null, meta?: TopologyMeta) => {
  overlay.value = value;
  remembered.value = meta?.remembered;
  forbidden.value = false;
  emit("loaded");
};

// A failed read leaves no overlay, so an earlier reason cannot hide the error state.
const onLoadFailed = (status?: number) => {
  overlay.value = null;
  remembered.value = undefined;
  forbidden.value = status === 403;
};

const focusNode = computed(() => {
  if (props.subject) return props.subject.incident.service ?? null;
  const placed = overlay.value?.incidents.find((i) => i.id === props.focusIncidentId);
  return placed?.service ?? null;
});

// The Service map tab shows the reason an incident is not drawn instead of a graph.
const unplaced = computed(() => {
  const subject = props.subject?.incident;
  return subject
    ? overlay.value?.not_on_graph.find((n) => n.incident.id === subject.id)
    : undefined;
});

// A window whose incidents are all listed beside the map, with none drawn, is not an empty window.
const emptyCopy = computed(() => {
  if (props.subject) {
    return {
      title: t("alerts.incidents.map.emptyTabTitle"),
      description: t("alerts.incidents.map.emptyTabDescription"),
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
  const more = overlay.value?.more ?? 0;
  return more > 0
    ? [{ key: "more", text: t("alerts.incidents.map.more", { count: more }, more) }]
    : [];
});

defineExpose({ refresh: () => graphRef.value?.refresh?.() });
</script>
