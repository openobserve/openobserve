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

<!-- Lines over time with the alerts' firings; a drag picks the range the lines below are read for. -->
<template>
  <section class="flex min-w-0 flex-col gap-1 p-3" data-test="incident-log-volume">
    <div class="flex min-h-6 flex-wrap items-center gap-x-4 gap-y-1 text-xs">
      <span class="flex items-center gap-1.5"
        ><span class="bg-accent size-2 rounded-xs" aria-hidden="true" />{{
          t("rum.stackLines")
        }}</span
      >
      <span
        v-if="errorsKnown !== 'none'"
        class="flex items-center gap-1.5"
        data-test="incident-log-volume-errors"
        ><span class="bg-severity-error-color size-2 rounded-xs" aria-hidden="true" />{{
          t("traces.groups.errors")
        }}<OIcon v-if="errorsKnown === 'some'" name="info-outline" size="xs" /><OTooltip
          v-if="errorsKnown === 'some'"
          :content="t('alerts.incidents.v8.telemetry.errorsSome')"
      /></span>
      <span v-if="marks.length" class="flex items-center gap-1.5">
        <span class="border-text-secondary h-3 border-s border-dashed" aria-hidden="true" />{{
          t("alerts.summaryFiring")
        }}</span
      >
      <span
        class="text-text-secondary ms-auto flex items-center gap-2"
        aria-live="polite"
        data-test="incident-log-volume-note"
      >
        <template v-if="selection">
          <span class="text-text-body font-medium">{{ spanText(selection) }}</span>
          <OButton
            variant="outline"
            size="xs"
            data-test="incident-log-volume-clear"
            @click="selection = null"
            >{{ t("alerts.groups.clearFilter") }}</OButton
          >
        </template>
        <template v-else-if="bars.length">{{
          t("alerts.incidents.v8.telemetry.dragHint", { bars: barsText })
        }}</template>
      </span>
    </div>

    <div class="relative h-36">
      <OSkeleton v-if="loading" class="h-full w-full" data-test="incident-log-volume-loading" />
      <OEmptyState
        v-else-if="refused"
        size="inline"
        preset="no-access"
        class="h-full"
        data-test="incident-log-volume-refused"
      />
      <OEmptyState
        v-else-if="failed"
        size="inline"
        variant="error"
        class="h-full"
        :title="t('alerts.incidents.v8.telemetry.volumeFailed')"
        data-test="incident-log-volume-error"
      >
        <template #actions>
          <OButton
            variant="outline"
            size="sm"
            icon-left="refresh"
            data-test="incident-log-volume-retry"
            @click="$emit('retry')"
            >{{ t("common.retry") }}</OButton
          >
        </template>
      </OEmptyState>
      <OEmptyState
        v-else-if="!bars.length"
        size="inline"
        icon="info-outline"
        class="h-full"
        :title="t('alerts.incidents.v8.telemetry.volumeEmpty')"
        :description="spanText(range)"
        data-test="incident-log-volume-empty"
      />
      <!-- ChartRenderer escape hatch: firing marks and a kept range over the bars, which no panel converter draws. -->
      <ChartRenderer
        v-else
        :data="chart"
        :label="summary"
        class="h-full w-full cursor-crosshair"
        @updated:data-zoom="onBrush"
        @click="onBar"
      />
    </div>

    <!-- The drag's keyboard twin: shown once a thumb has the focus. -->
    <div v-if="bars.length" class="sr-only px-2 focus-within:not-sr-only">
      <ORange
        :model-value="edges"
        :min="0"
        :max="bars.length"
        :step="1"
        size="sm"
        show-value
        :label="t('alerts.incidents.v8.telemetry.rangeLabel')"
        :format-value="edgeText"
        data-test="incident-log-volume-range"
        @update:model-value="draft = $event"
        @change="onEdges"
      />
    </div>
    <p
      v-if="missing.length"
      class="text-text-secondary text-xs"
      data-test="incident-log-volume-missing"
    >
      {{ t("alerts.incidents.v8.telemetry.volumeMissing", { streams: missing.join(", ") }) }}
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from "vue";
import useTheme from "@/composables/useTheme";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import ORange from "@/lib/forms/Range/ORange.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { AlertFiring } from "@/plugins/correlation/alertSignal";
import { useI18nTyped } from "@/types/i18n";
import { timelineMoment, timelineRange } from "../incidentFiringTimeline";
import type { TimeRange } from "./logSearch";
import { alertOrder, snapRange, volumeMarks, type VolumeBar, type VolumeStep } from "./logVolume";
import { fromChartTime, seriesSlot, volumeChart } from "./logVolumeChart";

const ChartRenderer = defineAsyncComponent(
  () => import("@/components/dashboards/panels/ChartRenderer.vue"),
);

const props = defineProps<{
  bars: VolumeBar[];
  step: VolumeStep;
  range: TimeRange;
  firings: AlertFiring[];
  /** Each alert's name by its id. */
  alertNames: ReadonlyMap<string, string>;
  zone: string;
  loading: boolean;
  failed: boolean;
  refused: boolean;
  errorsKnown: "all" | "some" | "none";
  /** Streams left out of the count because their search failed. */
  missing: string[];
  /** The time of the line the pointer is on. */
  hovered: number | null;
}>();

/** The picked range, on whole bars; null for the whole chart. */
const selection = defineModel<TimeRange | null>("selection", { required: true });

defineEmits<{ retry: [] }>();

const { t } = useI18nTyped();
const { isDark } = useTheme();

const width = computed(() => props.step.seconds * 1_000_000);
const alerts = computed(() => alertOrder(props.firings));
const marks = computed(() => volumeMarks(props.firings, props.range));

const spanText = ({ startTime, endTime }: TimeRange) =>
  timelineRange({ start: startTime, end: endTime }, props.zone);
const barsText = computed(() => {
  const { count, unit } = props.step;
  return t(`alerts.incidents.v8.telemetry.bars.${unit}`, { count });
});
const summary = computed(() =>
  t("alerts.incidents.v8.telemetry.volumeLabel", {
    count: props.bars.reduce((sum, bar) => sum + bar.lines, 0).toLocaleString(),
    range: spanText(props.range),
  }),
);

const firedWithin = (bar: VolumeBar) =>
  alerts.value.flatMap((id, index) => {
    const count = props.firings.filter(
      (f) => f.alert_id === id && f.fired_at >= bar.at && f.fired_at < bar.at + width.value,
    ).length;
    if (!count) return [];
    const name = props.alertNames.get(id) ?? id;
    return [
      {
        text: String(t("alerts.incidents.v8.telemetry.firedInBar", { name, count }, count)),
        series: seriesSlot(index),
      },
    ];
  });

const chart = computed(() => {
  // Read so a theme switch redraws with the new token values.
  void isDark.value;
  return {
    options: volumeChart({
      bars: props.bars,
      width: width.value,
      marks: marks.value,
      alerts: alerts.value,
      range: props.range,
      selection: selection.value,
      hovered: props.hovered,
      showErrors: props.errorsKnown !== "none",
      zone: props.zone,
      words: {
        lines: String(t("rum.stackLines")),
        errors: String(t("traces.groups.errors")),
        span: (bar) => String(spanText({ startTime: bar.at, endTime: bar.at + width.value })),
        firings: firedWithin,
      },
    }),
  };
});

const pick = (from: number, to: number) => {
  selection.value = snapRange(from, to, props.bars, props.range, props.step);
};
const onBrush = (zoom: { start?: unknown; end?: unknown }) => {
  const from = Number(zoom.start);
  const to = Number(zoom.end);
  if (!from || !to || from === to) return;
  pick(fromChartTime(from, props.zone), fromChartTime(to, props.zone));
};
const onBar = (params: { dataIndex?: number; componentType?: string } | undefined) => {
  const bar = props.bars[params?.dataIndex ?? -1];
  if (bar && params?.componentType !== "markLine") pick(bar.at, bar.at + width.value);
};

interface Edges {
  min: number;
  max: number;
}
const indexAt = (us: number) => (us - (props.bars[0]?.at ?? 0)) / width.value;
const picked = computed<Edges>(() =>
  selection.value
    ? {
        min: Math.max(0, Math.floor(indexAt(selection.value.startTime))),
        max: Math.min(props.bars.length, Math.ceil(indexAt(selection.value.endTime))),
      }
    : { min: 0, max: props.bars.length },
);
// Held while a thumb moves, so the lines are read again only once it rests.
const draft = ref<Edges | null>(null);
watch(selection, () => (draft.value = null));
const edges = computed(() => draft.value ?? picked.value);
const edgeAt = (index: number) =>
  Math.min(
    props.range.endTime,
    Math.max(props.range.startTime, (props.bars[0]?.at ?? 0) + index * width.value),
  );
const edgeText = (index: number) => String(timelineMoment(edgeAt(index), props.zone));
const onEdges = ({ min, max }: Edges) => {
  draft.value = null;
  if (max > min) pick(edgeAt(min), edgeAt(max));
};
</script>
