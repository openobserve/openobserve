<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <div class="text-xs" data-test="field-panel-duration-percentiles">
    <div
      v-if="status"
      class="text-3xs ps-4 pe-2"
      :class="status === 'refreshing' ? 'text-text-secondary' : 'text-icon-chip-warning-text'"
      data-test="field-panel-duration-status"
    >
      {{ t(VALUES_STATUS_TEXT[status]) }}
    </div>
    <div v-if="isLoading && !hasPercentiles" class="flex justify-center py-2">
      <OSpinner size="xs" />
    </div>
    <div
      v-else-if="hasPercentiles"
      class="transition-opacity"
      :class="status ? 'opacity-60' : ''"
      :aria-busy="isLoading || undefined"
      data-test="field-panel-duration-list"
    >
      <div
        v-for="p in percentileRows"
        :key="p.key"
        class="hover:bg-field-list-row-hover-bg flex h-6 items-center gap-2 ps-4 pe-2"
        :data-test="`field-panel-duration-${p.key}`"
      >
        <span class="text-text-secondary w-8 shrink-0">{{ p.label }}</span>
        <span class="text-field-list-label-text flex-1 font-mono">{{
          formatPercentile(percentiles[p.key])
        }}</span>
        <span class="flex gap-0.5">
          <OButton
            v-if="p.key !== 'max'"
            variant="ghost-primary"
            size="icon-chip"
            :aria-label="t('common.durationGte', { value: formatPercentile(percentiles[p.key]) })"
            :disabled="!!filterBlockedReason"
            focusable-unavailable
            :data-test="`field-panel-duration-gte-${p.key}`"
            @click.stop="emitFilter('>=', percentiles[p.key])"
          >
            {{ raw("≥") }}
            <OTooltip
              :content="
                filterBlockedReason ??
                t('common.durationGte', { value: formatPercentile(percentiles[p.key]) })
              "
            />
            <template v-if="filterBlockedReason" #unavailable-reason>{{
              filterBlockedReason
            }}</template>
          </OButton>
          <OButton
            variant="ghost-primary"
            size="icon-chip"
            :aria-label="t('common.durationLte', { value: formatPercentile(percentiles[p.key]) })"
            :disabled="!!filterBlockedReason"
            focusable-unavailable
            :data-test="`field-panel-duration-lte-${p.key}`"
            @click.stop="emitFilter('<=', percentiles[p.key])"
          >
            {{ raw("≤") }}
            <OTooltip
              :content="
                filterBlockedReason ??
                t('common.durationLte', { value: formatPercentile(percentiles[p.key]) })
              "
            />
            <template v-if="filterBlockedReason" #unavailable-reason>{{
              filterBlockedReason
            }}</template>
          </OButton>
        </span>
      </div>
    </div>
    <div v-else class="text-text-secondary py-1 ps-4">
      {{ errMsg || t("common.noValuesFound") }}
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, watch } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import useDurationPercentiles from "@/composables/useDurationPercentiles";
import { formatTimeWithSuffix } from "@/utils/zincutils";
import { VALUES_STATUS_TEXT } from "./useStaleFieldCounts";
import type { ExpansionLoadState, FieldValuesStatus, ValuesRequest } from "./fieldPanel.types";

const props = defineProps<{
  request: ValuesRequest;
  /** Why the bounds cannot be written into the query; null while they can. */
  filterBlockedReason?: I18nText | null;
  status?: FieldValuesStatus | null;
}>();

const emit = defineEmits<{
  "add-filter": [expression: string];
  "load-state": [state: ExpansionLoadState | null];
}>();

const { t } = useI18nTyped();

const PERCENTILE_LABELS = [
  { key: "p25", label: raw("P25") },
  { key: "p50", label: raw("P50") },
  { key: "p75", label: raw("P75") },
  { key: "p95", label: raw("P95") },
  { key: "p99", label: raw("P99") },
  { key: "max", label: t("traces.max") },
] as const;

const { percentiles, isLoading, errMsg, fetchPercentiles, cancelFetch } = useDurationPercentiles(t);

// A percentile the server left out has no bound to filter on, so it gets no row.
const percentileRows = computed(() =>
  PERCENTILE_LABELS.filter((p) => percentiles.value[p.key] !== null),
);
const hasPercentiles = computed(() => percentileRows.value.length > 0);

const formatPercentile = (value: number | null) => formatTimeWithSuffix(value ?? 0);

const requestKey = () => {
  const { streamName, whereClause, startTime, endTime, attempt } = props.request;
  return JSON.stringify([streamName, whereClause, startTime, endTime, attempt]);
};

let shownKey: string | null = null;

function load() {
  cancelFetch();
  const key = requestKey();
  // A refresh that failed or was stopped goes back to the request whose numbers are still shown.
  if (key === shownKey) {
    errMsg.value = "";
    return;
  }
  fetchPercentiles(
    {
      streamName: props.request.streamName,
      startTime: props.request.startTime,
      endTime: props.request.endTime,
      whereClause: props.request.whereClause,
    },
    () => {
      shownKey = key;
    },
  );
}

watch([isLoading, errMsg, hasPercentiles], () =>
  emit("load-state", {
    isLoading: isLoading.value,
    hasValues: hasPercentiles.value,
    errMsg: errMsg.value,
  }),
);

// Raw microseconds: a bound cut to the label or a whole number drops the slowest span.
function emitFilter(op: ">=" | "<=", value: number | null) {
  if (value === null) return;
  emit("add-filter", `duration${op}${value}`);
}

onMounted(load);

// Compared by value: the parent builds a fresh request object on every render.
// A failed status on the same request means a run stopped this load, which the request alone cannot tell.
watch([requestKey, () => props.status], ([key, status], [oldKey]) => {
  if (key !== oldKey) {
    load();
  } else if (status === "failed" && isLoading.value) {
    cancelFetch();
    errMsg.value = t("traces.failedToLoadPercentiles");
  }
});

onBeforeUnmount(() => {
  cancelFetch();
  emit("load-state", null);
});
</script>
