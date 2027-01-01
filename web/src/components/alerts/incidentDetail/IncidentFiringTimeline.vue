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

<!-- A lane per alert, plus people and AI lanes, with every mark at its exact time. -->
<template>
  <div class="flex min-w-0 flex-col gap-2" data-test="incident-firing-timeline">
    <div
      class="grid grid-cols-[minmax(0,11rem)_minmax(0,1fr)] gap-x-3 max-md:grid-cols-[minmax(0,7rem)_minmax(0,1fr)]"
    >
      <div class="flex min-w-0 flex-col">
        <div
          v-for="lane in lanes"
          :key="lane.key"
          class="flex min-w-0 flex-col justify-center"
          :class="laneHeight(lane)"
          data-test="incident-firing-timeline-lane"
        >
          <slot name="label" :lane="lane">
            <span class="flex min-w-0 items-center gap-1.5">
              <span
                v-if="lane.kind === 'alert'"
                class="size-2 shrink-0 rounded-xs"
                :style="seriesSwatch(slotOf(lane))"
                aria-hidden="true"
              />
              <OIcon
                v-else
                :name="lane.kind === 'ai' ? 'psychology' : 'person'"
                size="xs"
                class="text-icon-color shrink-0"
              />
              <OTruncatedText
                class="text-xs"
                :class="
                  lane.kind === 'alert' ? 'text-text-heading font-medium' : 'text-text-secondary'
                "
                >{{ lane.label }}</OTruncatedText
              >
            </span>
            <OTruncatedText v-if="lane.sub" class="text-text-secondary text-2xs">{{
              lane.sub
            }}</OTruncatedText>
          </slot>
        </div>
      </div>

      <!-- Time runs left to right in every language, as it does on the app's charts. -->
      <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- dragging a range is a mouse shortcut; the marks and range edges inside are the keyboard targets -->
      <div
        ref="plot"
        dir="ltr"
        role="group"
        :aria-label="t('alerts.incidents.v8.overview.timeline.label')"
        :aria-describedby="helpId"
        class="relative mx-1 select-none"
        :class="brush ? 'cursor-crosshair touch-pan-y' : ''"
        data-test="incident-firing-timeline-plot"
        @pointerdown="startDrag"
        @pointermove="onPointerMove"
        @pointerup="endDrag"
        @pointercancel="cancelDrag"
        @pointerleave="onPointerLeave"
        @keydown.esc="onEscape"
      >
        <span :id="helpId" class="sr-only">{{
          brush
            ? t("alerts.incidents.v8.overview.timeline.helpBrush")
            : t("alerts.incidents.v8.overview.timeline.help")
        }}</span>
        <div
          v-if="shownRange"
          class="bg-accent/15 border-accent pointer-events-none absolute inset-y-0 border-x-2"
          :style="{
            left: percent(positionOf(shownRange.start, domain)),
            right: percent(1 - positionOf(shownRange.end, domain)),
          }"
          data-test="incident-firing-timeline-range"
        />
        <div
          v-for="(lane, laneIndex) in lanes"
          :key="lane.key"
          class="border-border-default relative border-b"
          :class="laneHeight(lane)"
        >
          <span
            class="border-border-default absolute inset-x-0 top-1/2 border-t"
            :class="lane.kind === 'alert' ? '' : 'border-dashed'"
            aria-hidden="true"
          />
          <button
            v-for="(group, groupIndex) in groups[laneIndex]"
            :key="group.id"
            type="button"
            class="focus-visible:ring-accent absolute top-1/2 -translate-1/2 cursor-pointer before:absolute before:-inset-1 focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:outline-none"
            :class="[
              MARK_CLASS[lane.kind],
              lane.kind === 'people' ? TONE_CLASS[toneOf(group)] : '',
              group === activeGroup ? 'ring-accent ring-2 ring-offset-2' : '',
            ]"
            :style="{
              left: percent(group.x),
              ...(lane.kind === 'alert' ? seriesSwatch(slotOf(lane)) : {}),
            }"
            :tabindex="laneIndex === roving?.lane && groupIndex === roving.group ? 0 : -1"
            :aria-label="groupLabel(lane, group)"
            :aria-current="group === activeGroup || undefined"
            :data-place="`${laneIndex}-${groupIndex}`"
            :data-count="group.marks.length"
            data-test="incident-firing-timeline-mark"
            @click="onMarkClick($event, group)"
            @focus="onMarkFocus(laneIndex, groupIndex)"
            @blur="focused = null"
            @keydown="onMarkKey($event, laneIndex, groupIndex)"
          />
        </div>

        <template v-if="brush">
          <div
            v-for="edge in EDGES"
            :key="edge"
            role="slider"
            tabindex="0"
            class="focus-visible:bg-accent absolute inset-y-0 w-2 -translate-x-1/2 rounded-xs focus-visible:outline-none"
            :class="selection ? 'cursor-ew-resize' : 'pointer-events-none'"
            :style="{ left: percent(positionOf(edgeTime(edge), domain)) }"
            :aria-label="
              edge === 'start'
                ? t('alerts.incidents.v8.overview.timeline.rangeStart')
                : t('alerts.incidents.v8.overview.timeline.rangeEnd')
            "
            :aria-valuemin="domain.start"
            :aria-valuemax="domain.end"
            :aria-valuenow="edgeTime(edge)"
            :aria-valuetext="timelineMoment(edgeTime(edge), zone)"
            :data-test="`incident-firing-timeline-edge-${edge}`"
            @pointerdown.stop="startEdgeDrag($event, edge)"
            @keydown="onEdgeKey($event, edge)"
          />
        </template>

        <template v-if="activeGroup && activeTime !== null">
          <span
            class="border-text-heading pointer-events-none absolute inset-y-0 border-s"
            :style="{ left: percent(activeGroup.x) }"
            aria-hidden="true"
          />
          <span
            class="bg-text-heading text-text-inverse rounded-default text-2xs pointer-events-none absolute top-full z-10 mt-0.5 px-1.5 py-0.5 whitespace-nowrap tabular-nums"
            :class="edgeAlign(activeGroup.x)"
            :style="{ left: percent(activeGroup.x) }"
            data-test="incident-firing-timeline-flag"
            >{{ timelineMoment(activeTime, zone) }}</span
          >
        </template>

        <template v-if="tip">
          <span
            class="border-text-secondary pointer-events-none absolute inset-y-0 border-s border-dashed"
            :style="{ left: percent(tip.x) }"
            aria-hidden="true"
          />
          <div
            class="bg-surface-overlay border-tooltip-border rounded-default pointer-events-none absolute top-0 z-20 flex w-max max-w-64 flex-col gap-0.5 border px-2.5 py-1.5 text-xs shadow-md"
            :class="tip.x > 0.6 ? '-translate-x-[calc(100%+0.5rem)]' : 'translate-x-2'"
            :style="{ left: percent(tip.x) }"
            data-test="incident-firing-timeline-tip"
          >
            <span class="text-text-heading font-semibold tabular-nums">{{ tip.time }}</span>
            <span v-if="!tip.lines.length" class="text-text-secondary">{{
              t("alerts.incidents.v8.overview.timeline.nothingHere")
            }}</span>
            <span
              v-for="(line, i) in tip.lines"
              :key="i"
              class="text-text-body flex items-baseline gap-2"
            >
              <span class="min-w-0 break-words">{{ line.tip }}</span>
              <span v-if="line.count > 1" class="text-text-secondary shrink-0 tabular-nums">{{
                raw(`× ${line.count.toLocaleString(locale)}`)
              }}</span>
            </span>
            <span v-if="tip.more" class="text-text-secondary">{{
              t("alerts.incidents.v8.overview.timeline.more", { count: tip.more })
            }}</span>
          </div>
        </template>
      </div>

      <span aria-hidden="true" />
      <!-- The chosen firing's date takes the line above, so it never covers one of these. -->
      <div
        dir="ltr"
        class="relative mx-1 h-6"
        :class="activeMark ? 'mt-5' : ''"
        data-test="incident-firing-timeline-axis"
      >
        <span
          v-for="tick in ticks"
          :key="tick.at"
          class="text-text-secondary text-2xs absolute top-1.5 whitespace-nowrap tabular-nums"
          :class="edgeAlign(tick.x)"
          :style="{ left: percent(tick.x) }"
          >{{ tick.label }}</span
        >
      </div>
    </div>

    <div v-if="brush && selection" class="flex items-center gap-2 text-xs">
      <span
        role="status"
        class="text-text-secondary tabular-nums"
        data-test="incident-firing-timeline-range-text"
        >{{ timelineRange(selection, zone) }}</span
      >
      <OButton
        variant="outline"
        size="xs"
        icon-left="close"
        data-test="incident-firing-timeline-clear"
        @click="$emit('update:selection', null)"
        >{{ t("alerts.incidents.v8.overview.timeline.clearRange") }}</OButton
      >
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, useId } from "vue";
import { useElementSize } from "@vueuse/core";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { seriesSwatch } from "@/lib/data/SegmentedBar/OSegmentedBar.types";
import { getIntlLocale } from "@/locales";
import { raw, useI18nTyped } from "@/types/i18n";
import {
  groupMarks,
  hoverLines,
  marksNear,
  moveFocus,
  moveRangeEdge,
  positionOf,
  rangeBetween,
  sortedMarks,
  timeAt,
  timelineDomain,
  timelineMoment,
  timelineRange,
  timelineTicks,
  type MarkGroup,
  type MarkPlace,
  type RangeEdge,
} from "./incidentFiringTimeline";
import type { FiringLane, FiringTimelineEmits, FiringTimelineProps } from "./types";

// The chart palette has twelve series tokens.
const SERIES_SLOTS = 12;
// Drawn before the first measure, and where nothing can be measured.
const FALLBACK_WIDTH = 800;
const NEAR_PX = 5;
const TICK_PX = 110;
const EDGES: readonly RangeEdge[] = ["start", "end"];
const MARK_CLASS: Record<FiringLane["kind"], string> = {
  alert: "h-4.5 w-1.5 rounded-xs",
  people: "size-2 rounded-full",
  ai: "size-2 rounded-full bg-badge-purple-solid-bg",
};
const TONE_CLASS = {
  plain: "bg-status-info-text",
  good: "bg-status-success-text",
  bad: "bg-status-error-text",
} as const;
/** Marks too close to tell apart show the worst of them. */
const toneOf = ({ marks }: MarkGroup): keyof typeof TONE_CLASS =>
  marks.some(({ tone }) => tone === "bad")
    ? "bad"
    : marks.every(({ tone }) => tone === "good")
      ? "good"
      : "plain";

const props = withDefaults(defineProps<FiringTimelineProps>(), {
  brush: false,
  selection: null,
  activeMark: null,
});
const emit = defineEmits<FiringTimelineEmits>();
defineSlots<{
  /** Replaces a lane's name and note. */
  label?(props: { lane: FiringLane }): unknown;
}>();

const { t } = useI18nTyped();
const locale = getIntlLocale();
const helpId = useId();

const plot = ref<HTMLElement | null>(null);
const { width: measured } = useElementSize(plot);
const width = computed(() => measured.value || FALLBACK_WIDTH);

const domain = computed(() => timelineDomain(props.start, props.end));
const sorted = computed(() =>
  props.lanes.map((lane) => ({ key: lane.key, marks: sortedMarks(lane.marks) })),
);
const groups = computed(() =>
  sorted.value.map((lane) => groupMarks(lane.marks, domain.value, width.value)),
);
const ticks = computed(() =>
  timelineTicks(
    domain.value,
    props.zone,
    Math.min(5, Math.max(2, Math.floor(width.value / TICK_PX))),
  ),
);

const percent = (x: number) => `${x * 100}%`;
const slotOf = (lane: FiringLane) => ((lane.series ?? 0) % SERIES_SLOTS) + 1;
const laneHeight = (lane: FiringLane) => (lane.kind === "alert" ? "h-10" : "h-6");
// A label at either end grows inward, so the card never clips it.
const edgeAlign = (x: number) => {
  if (x < 0.06) return "";
  return x > 0.94 ? "-translate-x-full" : "-translate-x-1/2";
};

const groupTime = (group: MarkGroup) =>
  group.from === group.to
    ? timelineMoment(group.from, props.zone, true)
    : timelineRange({ start: group.from, end: group.to }, props.zone);
const groupLabel = (lane: FiringLane, group: MarkGroup) => {
  const time = groupTime(group);
  if (group.marks.length === 1) return raw(`${group.marks[0].tip}, ${time}`);
  const count = group.marks.length.toLocaleString(locale);
  return t("alerts.incidents.v8.overview.timeline.group", { lane: lane.label, count, time });
};

const active = computed(() => {
  if (!props.activeMark) return null;
  for (const lane of groups.value) {
    for (const group of lane) {
      const mark = group.marks.find((each) => each.id === props.activeMark);
      if (mark) return { group, at: mark.at };
    }
  }
  return null;
});
const activeGroup = computed(() => active.value?.group ?? null);
const activeTime = computed(() => active.value?.at ?? null);

// ── Hover and focus ─────────────────────────────────────────────────────────

const pointerX = ref<number | null>(null);
const focused = ref<MarkPlace | null>(null);
const near = computed(() => {
  if (pointerX.value === null) return null;
  const span = domain.value.end - domain.value.start;
  const at = timeAt(pointerX.value, domain.value);
  return { at, ...marksNear(sorted.value, at, (NEAR_PX / width.value) * span) };
});

const tip = computed(() => {
  if (drag.value) return null;
  if (near.value && pointerX.value !== null) {
    const { nearest, lines, more, at } = near.value;
    const time = nearest
      ? timelineMoment(nearest.at, props.zone, true)
      : timelineMoment(at, props.zone);
    return { x: pointerX.value, time, lines, more };
  }
  const group = focused.value && groups.value[focused.value.lane]?.[focused.value.group];
  if (!group || !focused.value) return null;
  const lines = hoverLines(props.lanes[focused.value.lane].key, group.marks);
  return { x: group.x, time: groupTime(group), lines: lines.slice(0, 6), more: 0 };
});

let hovered: string | null = null;
const setHovered = (id: string | null) => {
  if (id === hovered) return;
  hovered = id;
  emit("hover", id);
};

const placeOf = (event: PointerEvent) => {
  const box = plot.value?.getBoundingClientRect();
  if (!box?.width) return 0;
  return Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
};

// ── Range ───────────────────────────────────────────────────────────────────

const drag = ref<{ from: number; to: number } | null>(null);
let pressed: { from: number } | null = null;
let dragged = false;

const draft = computed(() =>
  drag.value ? rangeBetween(drag.value.from, drag.value.to, domain.value) : null,
);
const shownRange = computed(() => (drag.value ? draft.value : props.selection));
const edgeTime = (edge: RangeEdge) => props.selection?.[edge] ?? domain.value[edge];

const press = (event: PointerEvent, from: number) => {
  dragged = false;
  if (!props.brush || event.button !== 0) return;
  pressed = { from };
};
const startDrag = (event: PointerEvent) => press(event, placeOf(event));
// An edge drags against the opposite one, which stays where it is.
const startEdgeDrag = (event: PointerEvent, edge: RangeEdge) =>
  press(event, positionOf(edgeTime(edge === "start" ? "end" : "start"), domain.value));

const onPointerMove = (event: PointerEvent) => {
  pointerX.value = placeOf(event);
  setHovered(near.value?.nearest?.id ?? null);
  if (!pressed) return;
  if (!drag.value) {
    if (!rangeBetween(pressed.from, pointerX.value, domain.value)) return;
    plot.value?.setPointerCapture?.(event.pointerId);
    dragged = true;
  }
  drag.value = { from: pressed.from, to: pointerX.value };
};
const cancelDrag = () => {
  pressed = null;
  drag.value = null;
};
const endDrag = () => {
  const picked = draft.value;
  cancelDrag();
  if (picked) emit("update:selection", picked);
};
const onPointerLeave = () => {
  if (drag.value) return;
  pressed = null;
  pointerX.value = null;
  setHovered(null);
};

const onEdgeKey = (event: KeyboardEvent, edge: RangeEdge) => {
  const moved = moveRangeEdge(props.selection, edge, event.key, domain.value);
  if (moved === undefined) return;
  event.preventDefault();
  emit("update:selection", moved);
};
// Esc drops the range first; the page only sees the key when there is none.
const onEscape = (event: KeyboardEvent) => {
  if (!drag.value && !props.selection) return;
  event.preventDefault();
  if (drag.value) cancelDrag();
  else emit("update:selection", null);
};

// ── Marks ───────────────────────────────────────────────────────────────────

const lastPlace = ref<MarkPlace | null>(null);
// One tab stop for every mark; the arrow keys move inside it.
const roving = computed<MarkPlace | null>(() => {
  const last = lastPlace.value;
  if (last && groups.value[last.lane]?.[last.group]) return last;
  const lane = groups.value.findIndex((each) => each.length);
  return lane < 0 ? null : { lane, group: 0 };
});

const onMarkFocus = (lane: number, group: number) => {
  focused.value = { lane, group };
  lastPlace.value = focused.value;
};
const onMarkClick = (event: MouseEvent, group: MarkGroup) => {
  // The click that ends a drag over a mark picks a range, not the mark; a key press has no detail.
  if (dragged && event.detail > 0) dragged = false;
  else emit("select", group.id);
};
const onMarkKey = async (event: KeyboardEvent, lane: number, group: number) => {
  const next = moveFocus(groups.value, { lane, group }, event.key);
  if (!next) return;
  event.preventDefault();
  lastPlace.value = next;
  await nextTick();
  plot.value?.querySelector<HTMLElement>(`[data-place="${next.lane}-${next.group}"]`)?.focus();
};
</script>
