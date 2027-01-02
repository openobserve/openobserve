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

<!-- The incident's log streams: how many lines came in, the lines or their patterns, and what the cluster did. -->
<template>
  <div class="flex h-full min-w-0 flex-1 flex-col overflow-hidden" data-test="incident-logs">
    <CorrelationEventHeader
      :context-chips="chips"
      :semantic-groups="chipGroups"
      overflow-mode="responsive"
    >
      <template v-if="scope.target" #chip-actions>
        <TelemetryScopeSwitch v-model="scope.scope" :target="scope.target" />
      </template>
    </CorrelationEventHeader>

    <!-- The end space is the last card's margin: as padding it would leave rows showing under a stuck pager. -->
    <div
      class="px-page-edge flex min-h-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto pt-3 [&>:last-child]:mb-3"
    >
      <OInlineNotice
        v-if="scope.leftOut.length"
        wrap
        :text="t('alerts.incidents.v8.telemetry.leftOut', { streams: scope.leftOut.join(', ') })"
        data-test="incident-logs-left-out"
      />
      <OCard variant="glass" class="shrink-0">
        <IncidentLogVolume
          v-model:selection="selection"
          :bars="volume.bars"
          :step="volume.step"
          :range="wholeRange"
          :firings="correlation.alertFirings"
          :alert-names="alertNames"
          :zone="zone"
          :loading="volume.loading && searches.length > 0"
          :failed="!!volume.error"
          :refused="volume.refused"
          :errors-known="volume.errorsKnown"
          :missing="volume.failed"
          :hovered="hovered"
          @retry="volume.retry()"
        />
      </OCard>

      <OCard variant="glass" class="min-h-96 flex-1 overflow-clip!">
        <div
          class="border-border-subtle flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-3 py-2"
        >
          <OToggleGroup
            v-if="patternsAllowed"
            v-model="view"
            :aria-label="t('alerts.incidents.v8.telemetry.viewLabel')"
            data-test="incident-logs-view"
          >
            <OToggleGroupItem value="lines" size="sm" data-test="incident-logs-view-lines">{{
              t("rum.stackLines")
            }}</OToggleGroupItem>
            <OToggleGroupItem value="patterns" size="sm" data-test="incident-logs-view-patterns">{{
              t("search.showPatternsLabel")
            }}</OToggleGroupItem>
          </OToggleGroup>
          <ODimensionChip
            v-if="onlyStream"
            dim-key="stream"
            :key-label="t('alerts.streamName')"
            :value="onlyStream"
            removable
            :remove-label="t('alerts.incidents.v8.telemetry.allStreams')"
            remove-data-test="incident-logs-all-streams"
            data-test="incident-logs-only-stream"
            @remove="onlyStream = null"
          />
          <span
            v-if="view === 'lines' && linesNote"
            class="text-text-secondary text-xs"
            data-test="incident-logs-lines-note"
            >{{ linesNote }}</span
          >
          <div class="ms-auto flex items-center gap-2">
            <OButton
              v-if="view === 'lines'"
              :variant="wrap ? 'primary' : 'ghost'"
              size="icon-sm"
              :aria-label="t('search.messageWrapContent')"
              :aria-pressed="wrap"
              data-test="incident-logs-wrap"
              @click="wrap = !wrap"
              ><OIcon name="wrap-text" size="sm" /><OTooltip
                :content="t('search.messageWrapContent')"
            /></OButton>
            <OButton
              v-if="searches.length === 1"
              variant="outline"
              size="sm"
              icon-left="open-in-new"
              data-test="incident-logs-open"
              @click="openInLogs(searches[0])"
              >{{ t("alerts.incidents.rcaSummary.openInLogs") }}</OButton
            >
            <ODropdown v-else-if="searches.length" align="end">
              <template #trigger>
                <OButton
                  variant="outline"
                  size="sm"
                  icon-left="open-in-new"
                  icon-right="expand-more"
                  data-test="incident-logs-open"
                  >{{ t("alerts.incidents.rcaSummary.openInLogs") }}</OButton
                >
              </template>
              <ODropdownItem
                v-for="search in searches"
                :key="search.stream"
                :data-test="`incident-logs-open-${search.stream}`"
                @select="openInLogs(search)"
                >{{ raw(search.stream) }}</ODropdownItem
              >
            </ODropdown>
          </div>
        </div>
        <CorrelatedLogsTable
          v-if="view === 'lines'"
          v-model:wrap="wrap"
          class="min-h-0 flex-1"
          :service-name="correlation.data?.serviceName ?? ''"
          :matched-dimensions="correlation.matchedDimensions"
          :additional-dimensions="{}"
          :log-streams="streams"
          source-stream="incidents"
          source-type="incidents"
          :available-dimensions="correlation.availableDimensions"
          :semantic-groups="correlation.semanticGroups"
          :fts-fields="[]"
          :time-range="shownRange"
          hide-view-related-button
          hide-search-term-actions
          hide-dimension-filters
          hide-reset-filters-button
          hide-header
          readable
          sticky-pagination
          @row-hover="hovered = $event"
        />
        <IncidentLogPatterns v-else :org="org" :searches="searches" :range="shownRange" />
      </OCard>

      <IncidentClusterEvents
        :org="org"
        :place="place"
        :range="wholeRange"
        :zone="zone"
        :reveal="anchor === CLUSTER_EVENTS_ANCHOR"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, toRef, watch } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { useOrgId } from "@/composables/query";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import CorrelatedLogsTable from "@/plugins/correlation/CorrelatedLogsTable.vue";
import CorrelationEventHeader from "@/plugins/correlation/CorrelationEventHeader.vue";
import { useCorrelatedByChips } from "@/plugins/correlation/useCorrelatedByChips";
import type { IncidentWithAlerts } from "@/services/incidents";
import { raw, useI18nTyped } from "@/types/i18n";
import { buildFeatureGateContext, checkFeatureAccess } from "@/utils/enterpriseFeatures";
import type { IncidentCorrelationView } from "../composables/useIncidentCorrelation";
import { CLUSTER_EVENTS_ANCHOR } from "../types";
import IncidentClusterEvents from "./IncidentClusterEvents.vue";
import IncidentLogPatterns from "./IncidentLogPatterns.vue";
import IncidentLogVolume from "./IncidentLogVolume.vue";
import { logSearches, logsRoute, type LogSearch, type TimeRange } from "./logSearch";
import { linesWithin } from "./logVolume";
import TelemetryScopeSwitch from "./TelemetryScopeSwitch.vue";
import { useIncidentScene } from "./useIncidentScene";
import { useLogVolume } from "./useLogVolume";
import { useTelemetryScope } from "./useTelemetryScope";

/** `useCorrelatedLogs` lists at most this many lines of each stream. */
const LINES_PER_STREAM = 100;

const props = defineProps<{
  incident: IncidentWithAlerts;
  correlation: IncidentCorrelationView;
  /** The stream to open on, or the cluster events. */
  anchor?: string;
}>();

const { t } = useI18nTyped();
const store = useStore();
const router = useRouter();
const org = useOrgId();
const { zone, wholeRange, place } = useIncidentScene(
  toRef(props, "incident"),
  toRef(props, "correlation"),
);

const allStreams = computed(() => props.correlation.data?.logStreams ?? []);
const { chips, groups: chipGroups } = useCorrelatedByChips(org, {
  get matchedDimensions() {
    return props.correlation.matchedDimensions;
  },
  get logStreams() {
    return allStreams.value;
  },
  get semanticGroups() {
    return props.correlation.semanticGroups;
  },
});

const scope = useTelemetryScope({
  org,
  type: "logs",
  streams: allStreams,
  firings: toRef(() => props.correlation.alertFirings),
  groups: toRef(() => props.correlation.semanticGroups),
});

const onlyStream = ref<string | null>(null);
watch(
  () => props.anchor,
  (anchor) => {
    onlyStream.value = allStreams.value.some((s) => s.stream_name === anchor)
      ? (anchor ?? null)
      : null;
  },
  { immediate: true },
);
const streams = computed(() =>
  onlyStream.value
    ? scope.streams.filter((stream) => stream.stream_name === onlyStream.value)
    : scope.streams,
);
const searches = computed(() =>
  logSearches(streams.value, props.correlation.matchedDimensions, props.correlation.semanticGroups),
);

const selection = ref<TimeRange | null>(null);
watch(wholeRange, () => (selection.value = null));
const shownRange = computed(() => selection.value ?? wholeRange.value);

const volume = useLogVolume({
  org,
  searches,
  range: wholeRange,
  columns: toRef(() => scope.columns),
  columnsPending: toRef(() => scope.columnsPending),
  timestampColumn: computed(() => store.state.zoConfig?.timestamp_column || "_timestamp"),
});
const linesNote = computed(() => {
  const total = linesWithin(volume.bars, shownRange.value, volume.step);
  if (total <= LINES_PER_STREAM * searches.value.length) return null;
  const count = total.toLocaleString();
  return searches.value.length === 1
    ? t("alerts.incidents.v8.telemetry.newestLines", { shown: LINES_PER_STREAM, count })
    : t("alerts.incidents.v8.telemetry.newestLinesEach", { shown: LINES_PER_STREAM, count });
});

const patternsAllowed = computed(
  () => checkFeatureAccess("logPatterns", buildFeatureGateContext(store.state.zoConfig)).allowed,
);
const view = ref<"lines" | "patterns">("lines");
const wrap = ref(false);
const hovered = ref<number | null>(null);
watch([view, shownRange, streams], () => (hovered.value = null));

const alertNames = computed(
  () => new Map(props.incident.triggers.map((firing) => [firing.alert_id, firing.alert_name])),
);

const openInLogs = (search: LogSearch) =>
  window.open(
    router.resolve(logsRoute(search, shownRange.value, org.value)).href,
    "_blank",
    "noopener",
  );
</script>
