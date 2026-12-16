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

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useStore } from "vuex";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { compactDuration, formatNumber } from "@/utils/alerts/alertCopy";
import AlertMetricLabels from "./AlertMetricLabels.vue";
import AlertSampleEvents from "./AlertSampleEvents.vue";
import { useMetricLabels, useStreamDayCount, useStreamSamples } from "./streamContents";

const props = defineProps<{
  streamName: string;
  streamType: string;
  /** The stream's list-row stats; `doc_time_max` says when data last arrived. */
  stats?: { doc_time_max?: number };
}>();
const emit = defineEmits<{
  /** A label to group by, or with a value, a matcher to add to the query. */
  (e: "insert", payload: { label: string; value?: string }): void;
}>();

interface Part {
  id: string;
  text?: I18nText;
  failed?: boolean;
}

const { t } = useI18nTyped();
const store = useStore();
const open = ref(false);
const isMetrics = computed(() => props.streamType === "metrics");
const statsLastUs = computed(() => Number(props.stats?.doc_time_max ?? 0));
// Loaded here, not inside the fold, so the line can date the newest event and opening shows them at once.
const labels = useMetricLabels(() => (isMetrics.value ? props.streamName : ""));
const samples = useStreamSamples(
  () => props.streamName,
  () => props.streamType,
  () => statsLastUs.value,
);
const day = useStreamDayCount(
  () => props.streamName,
  () => props.streamType,
);
const separator = raw(" · ");

// The newest sampled event is fresher than the stats, which lag ingestion.
const lastUs = computed(() => {
  const column = store.state.zoConfig?.timestamp_column || "_timestamp";
  return Math.max(statsLastUs.value, Number(samples.hits.value[0]?.[column] ?? 0));
});
const settled = (state: string) => state === "ready" || state === "failed";
const noData = computed(
  () => !lastUs.value && settled(samples.state.value) && day.count.value === 0,
);

const lastPart = computed<Part>(() => {
  if (!lastUs.value) return { id: "last" };
  const ago = compactDuration(Math.max(0, (Date.now() * 1000 - lastUs.value) / 1_000_000), t);
  return { id: "last", text: t("alerts.form.watch.lastEvent", { ago }) };
});

const countPart = computed<Part>(() => {
  if (day.state.value === "failed")
    return { id: "count", text: t("alerts.form.watch.dayCountFailed"), failed: true };
  const count = day.count.value;
  if (count === undefined) return { id: "count" };
  return {
    id: "count",
    text: t("alerts.form.watch.dayCount", { count: formatNumber(count) }, count),
  };
});

const labelsPart = computed<Part>(() => {
  if (labels.state.value === "failed")
    return { id: "labels", text: t("alerts.form.watch.labelsFailed"), failed: true };
  if (labels.state.value !== "ready") return { id: "labels" };
  const count = labels.labels.value.length;
  return {
    id: "labels",
    text: t("alerts.form.watch.labelCount", { count: formatNumber(count) }, count),
  };
});

const parts = computed(() => [
  // Neither the stats nor the samples date an event, so there is no time to wait for.
  ...(lastUs.value || !settled(samples.state.value) ? [lastPart.value] : []),
  // A range limit counts fewer hours than the line names.
  ...(day.state.value === "ready" && day.partial.value ? [] : [countPart.value]),
  ...(isMetrics.value ? [labelsPart.value] : []),
]);

watch(
  () => [props.streamName, props.streamType],
  () => (open.value = false),
);
</script>

<template>
  <div class="flex min-w-0 flex-col gap-2" data-test="add-alert-stream-contents">
    <p
      class="text-text-secondary m-0 flex min-h-5 min-w-0 flex-wrap items-center gap-x-1.5 text-xs leading-5"
      data-test="add-alert-stream-contents-line"
    >
      <span v-if="noData" data-test="add-alert-stream-contents-empty">{{
        t("alerts.form.watch.noDataYet")
      }}</span>
      <template v-else>
        <template v-for="(part, index) in parts" :key="part.id">
          <span v-if="index" aria-hidden="true">{{ separator }}</span>
          <OSkeleton
            v-if="!part.text"
            type="text"
            animation="none"
            class="inline-block! h-3 w-16 align-middle"
            :data-test="`add-alert-stream-contents-${part.id}-loading`"
          />
          <span
            v-else
            :class="part.failed ? 'text-status-error-text' : ''"
            :data-test="`add-alert-stream-contents-${part.id}`"
            >{{ part.text }}</span
          >
        </template>
        <span v-if="parts.length" aria-hidden="true">{{ separator }}</span>
        <button
          type="button"
          class="text-text-link cursor-pointer border-none bg-transparent p-0 underline"
          :aria-expanded="open"
          data-test="add-alert-stream-contents-toggle"
          @click="open = !open"
        >
          {{ open ? t("alerts.form.watch.hideSample") : t("alerts.form.watch.showSample") }}
        </button>
      </template>
    </p>
    <template v-if="open && !noData">
      <AlertMetricLabels
        v-if="isMetrics"
        :stream-name="streamName"
        :source="labels"
        @insert="emit('insert', $event)"
      />
      <AlertSampleEvents :stream-name="streamName" :stream-type="streamType" :source="samples" />
    </template>
  </div>
</template>
