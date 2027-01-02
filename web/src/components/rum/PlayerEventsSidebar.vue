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
  <!-- eslint-disable-next-line local/no-hardcoded-px -- 1-device-pixel trim off a 100% width to dodge sub-pixel overflow; a rem inset would open a visible gap -->
  <div class="relative-position flex h-full w-[calc(100%-1px)] flex-col overflow-hidden">
    <AppTabs :tabs="tabs" v-model:active-tab="activeTab" class="mx-2! mt-2! px-2 py-1" />
    <template v-if="activeTab === 'tags'">
      <div data-test="event-metadata" class="sticky top-0 flex p-2 px-3">
        <div class="flex w-full flex-col">
          <OTruncatedText as="div" class="w-full pb-2 text-xs">
            <OIcon name="person" size="sm" class="pe-1" />
            {{ sessionDetails.user_label || t("common.unknownUser") }}
          </OTruncatedText>
          <OTruncatedText as="div" class="mb-2 w-full pe-1 text-xs">
            <OIcon name="schedule" size="sm" class="pe-1" />
            {{ sessionDetails.date }}
          </OTruncatedText>
          <OTruncatedText as="div" class="mb-2 w-full pe-1 text-xs">
            <OIcon name="settings" size="sm" class="pe-1" />
            {{ browserOs }}
          </OTruncatedText>
          <OTruncatedText as="div" class="mb-2 w-full text-xs">
            <OIcon name="language" size="sm" class="pe-1" />
            {{ sessionDetails.ip }}
          </OTruncatedText>
          <OTruncatedText as="div" class="mb-2 w-full text-xs">
            <OIcon name="location-on" size="sm" class="pe-1" />
            {{ sessionDetails.city }}, {{ sessionDetails.country }}
          </OTruncatedText>
        </div>
      </div>
    </template>
    <!-- KeepAlive sits OUTSIDE the tab branch chain so toggling deactivates the
    traces tab instead of destroying it — a remount used to refire the whole
    fetch pipeline (rum query + stream resolution + metadata) on every
    Breadcrumbs↔Traces switch. The sidebar dies with SessionViewer, so nothing
    leaks across sessions. -->
    <KeepAlive>
      <PlayerTracesTab
        v-if="activeTab === 'traces'"
        :session-id="sessionId"
        :current-time="currentTime"
        :start-time="startTime"
        :end-time="endTime"
        :rum-window-us="rumWindowUs"
        @event-emitted="(type, payload) => emit('event-emitted', type, payload)"
      />
    </KeepAlive>
    <template v-if="activeTab !== 'tags' && activeTab !== 'traces'">
      <div class="flex w-full items-center justify-between px-1.5 pt-2">
        <div class="w-[60%] pe-1">
          <OInput
            v-model="searchEvent"
            clearable
            :placeholder="t('rum.searchEvents')"
            @update:model-value="searchEvents"
          />
        </div>
        <div class="event-type-selector relative-position w-[40%] ps-1">
          <OSelect
            v-model="selectedEventTypes"
            :options="eventOptions"
            multiple
            labelKey="label"
            valueKey="value"
            data-test="player-events-filter-select"
            @update:model-value="searchEvents(searchEvent)"
          />
        </div>
      </div>
      <OSeparator class="my-2" />
      <div class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-2">
        <template
          v-for="(filteredEvent, index) in filteredEvents"
          :key="filteredEvent.id + '-' + index"
        >
          <div
            role="button"
            tabindex="0"
            class="rounded-default hover:bg-interactive-hover-bg hover:text-text-body focus-visible:ring-accent mb-1 cursor-pointer px-2 py-2 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
            @click="handleEventClick(filteredEvent)"
            @keydown.enter.self.prevent="handleEventClick(filteredEvent)"
            @keydown.space.self.prevent="handleEventClick(filteredEvent)"
            :data-test="`player-event-row-${filteredEvent.type}`"
          >
            <div class="flex min-w-0 items-center">
              <div class="me-3 shrink-0" data-test="event-display-time">
                {{ filteredEvent.displayTime }}
              </div>
              <OTag
                type="rumEventType"
                :value="filteredEvent.type"
                class="me-3 shrink-0"
                data-test="event-type-badge"
              />
              <template
                v-if="filteredEvent.frustration_types && filteredEvent.frustration_types.length > 0"
              >
                <FrustrationEventBadge
                  :frustration-types="filteredEvent.frustration_types"
                  class="me-1 shrink-0"
                />
              </template>
              <OTruncatedText data-test="event-name">{{ filteredEvent.name }}</OTruncatedText>
              <OTag
                v-if="markedSet.has(filteredEvent.timestamp)"
                :label="t('rum.analytics.viewer.stepMark')"
                variant="primary-soft"
                size="xs"
                class="ms-2 shrink-0"
                data-test="session-viewer-funnel-step-mark"
              />
            </div>
          </div>
        </template>
        <div
          v-if="loading && !filteredEvents.length"
          class="flex flex-col gap-3 px-2 py-2"
          aria-busy="true"
          data-test="player-events-loading"
        >
          <OSkeleton v-for="i in 6" :key="i" type="text" />
        </div>
        <OEmptyState
          v-else-if="!filteredEvents.length"
          size="inline"
          icon="search-off"
          :title="t('logs.noEvents.title')"
          data-test="player-events-empty"
        />
      </div>
    </template>
  </div>
</template>

<script lang="ts" setup>
import { computed, ref, shallowRef, watch, type PropType } from "vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import AppTabs from "../common/AppTabs.vue";

import { useI18nTyped, type I18nText } from "@/types/i18n";
import FrustrationEventBadge from "./FrustrationEventBadge.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import PlayerTracesTab from "./PlayerTracesTab.vue";
import { browserOsLabel } from "@/utils/rum/browserOs";
import analytics from "@/services/product_analytics";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";

const { t } = useI18nTyped();

const props = defineProps({
  events: {
    type: Array,
    required: true,
  },
  sessionDetails: {
    type: Object,
    required: true,
  },
  sessionId: {
    type: String,
    default: "",
  },
  currentTime: {
    type: Number,
    default: 0,
  },
  startTime: {
    type: Number,
    default: 0,
  },
  endTime: {
    type: Number,
    default: 0,
  },
  rumWindowUs: {
    type: Object as PropType<{ start: number; end: number } | null>,
    default: null,
  },
  markedTimestamps: {
    type: Array as PropType<number[]>,
    default: () => [],
  },
  loading: {
    type: Boolean,
    default: false,
  },
});

const browserOs = computed(() =>
  browserOsLabel(props.sessionDetails.browser, props.sessionDetails.os, t("common.unknown")),
);

const markedSet = computed(() => new Set(props.markedTimestamps));

const activeTab = ref<string>("breadcrumbs");
watch(activeTab, (tab) => analytics.track("rum_session_sidebar_tab_switched", { tab }));

const tabs: Array<{
  label: I18nText;
  value: string;
  icon: string;
  style: Record<string, string>;
}> = [
  {
    label: t("rum.breadcrumbs"),
    value: "breadcrumbs",
    icon: "send",
    style: {
      width: "fit-content",
      padding: "0.5rem 0.625rem",
      "margin-right": "0.25rem",
    },
  },
  {
    label: t("rum.tags"),
    value: "tags",
    icon: "tag",
    style: { width: "fit-content", padding: "0.5rem 0.625rem" },
  },
  {
    label: t("rum.traces"),
    value: "traces",
    icon: "timeline",
    style: { width: "fit-content", padding: "0.5rem 0.625rem" },
  },
];

const emit = defineEmits(["event-emitted"]);

const filteredEvents = shallowRef<any[]>([]);

watch(
  () => props.events,
  () => {
    filteredEvents.value = [...props.events];
  },
  { immediate: true },
);

const selectedEventTypes = ref<string[]>([
  "error",
  "action",
  "view",
  "frustration",
  "failed_request",
]);
const searchEvent = ref<string>("");

const eventOptions = [
  { label: t("rum.playerEvents.error"), value: "error" },
  { label: t("rum.playerEvents.action"), value: "action" },
  { label: t("rum.playerEvents.view"), value: "view" },
  { label: t("rum.playerEvents.frustration"), value: "frustration" },
  { label: t("rum.playerEvents.failedRequest"), value: "failed_request" },
];

const searchEvents = (value: string | number | null) => {
  if (value === null) {
    value = "";
  }
  const _value = value.toString();
  filteredEvents.value = props.events.filter((event: any) => {
    // If no event types are selected, show all events
    const shouldShow =
      selectedEventTypes.value.length === 0
        ? true
        : (() => {
            // Check if event type is selected
            const isTypeSelected = selectedEventTypes.value.includes(event.type);

            // Check if frustration filter is active and event has frustrations
            const hasFrustration = event.frustration_types && event.frustration_types.length > 0;
            const showFrustration =
              selectedEventTypes.value.includes("frustration") && hasFrustration;

            // Show event if its type is selected OR if frustration filter is active and event has frustrations
            return isTypeSelected || showFrustration;
          })();

    // Apply text search filter
    const matchesSearch = (event.type + " " + event?.name)
      .toLowerCase()
      .includes(_value.toString().toLowerCase());

    return shouldShow && matchesSearch;
  });
};

const handleEventClick = (event: any) => {
  emit("event-emitted", "event-click", event);
};
</script>
