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

<!-- A failed search says so with Retry, and only the first few scores render; the rest fold behind "+N more". -->
<template>
  <template v-if="loading && chips.length === 0">
    <OSkeleton
      v-for="n in 2"
      :key="n"
      type="rect"
      animation="wave"
      class="rounded-default me-[0.325rem] w-16 shrink-0"
      :class="dense ? 'h-4.75' : 'h-5.5'"
      :data-test="`trace-score-chips-skeleton-${n}`"
    />
  </template>

  <OTooltip
    v-for="chip in visibleChips"
    :key="chip.key"
    side="bottom"
    max-width="17.5rem"
    hoverable
    content-class="p-0!"
  >
    <OTag
      type="metricChip"
      class="text-2xs bg-surface-base border-border-default hover:bg-surface-panel me-[0.325rem] shrink-0 border border-s-[0.1875rem] border-solid px-1.5 transition-all duration-200 hover:-translate-y-px"
      :class="[
        chip.failing ? 'border-s-badge-amber-ol-border' : 'border-s-badge-success-ol-border',
        dense ? 'h-4.75' : 'h-5.5',
      ]"
      :data-test="`trace-score-chip-${chip.key}`"
      :data-failing="chip.failing ? '' : undefined"
    >
      <template #icon><OIcon name="task-alt" size="xs" /></template>
      <span
        class="text-3xs text-text-secondary me-0.75 font-medium"
        :class="run ? 'whitespace-nowrap' : 'max-w-20 truncate'"
        >{{ chip.label }}</span
      >
      <span class="text-3xs text-text-body font-semibold">{{ chip.value }}</span>
    </OTag>

    <template #content>
      <TraceScoreDetail :chip="chip" class="w-58 px-3 py-2.25" />
    </template>
  </OTooltip>

  <ODropdown v-if="overflowCount > 0" side="bottom" align="start" content-class="p-0!">
    <template #trigger>
      <OTag
        type="metricChip"
        clickable
        class="text-2xs bg-surface-base border-border-default hover:bg-surface-panel me-[0.325rem] shrink-0 cursor-pointer border border-solid px-1.5 transition-all duration-200 hover:-translate-y-px"
        :class="dense ? 'h-4.75' : 'h-5.5'"
        data-test="trace-score-chips-overflow"
      >
        <span class="text-3xs text-text-body font-semibold">{{
          t("onlineEvals.traceScoreChip.moreCount", { count: overflowCount })
        }}</span>
      </OTag>
    </template>

    <div class="flex max-h-96 w-72 flex-col" data-test="trace-score-chips-overflow-panel">
      <div
        class="border-border-default sticky top-0 z-1 flex items-center gap-1.5 border-b px-3 py-2"
      >
        <OIcon name="task-alt" size="xs" class="text-status-success-text" />
        <span
          class="text-text-heading text-xs font-bold"
          data-test="trace-score-chips-overflow-title"
        >
          {{ t("onlineEvals.traceScoreChip.allScores", { count: chips.length }) }}
        </span>
      </div>
      <div class="flex flex-col gap-1.5 overflow-y-auto p-1.5">
        <div
          v-for="chip in chips"
          :key="chip.key"
          class="bg-surface-panel border-border-default rounded-default border p-1.75"
        >
          <TraceScoreDetail :chip="chip" />
        </div>
      </div>
    </div>
  </ODropdown>

  <span
    v-if="!loading && failed"
    class="text-3xs text-status-error-text inline-flex shrink-0 items-center gap-1"
    data-test="trace-score-chips-failed"
  >
    {{ t("onlineEvals.traceScoreChip.loadFailed") }}
    <OButton variant="ghost" size="xs" data-test="trace-score-chips-retry" @click.stop="refresh">
      {{ t("common.retry") }}
    </OButton>
  </span>
  <slot v-else-if="!loading && chips.length === 0" name="empty" />
</template>

<script setup lang="ts">
import { computed, watch } from "vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import { useI18nTyped } from "@/types/i18n";
import TraceScoreDetail from "./TraceScoreDetail.vue";
import { useTraceScoreChips } from "./composables/useTraceScoreChips";
import type { TraceScoreScope } from "./utils/traceScoreSql";

/** Chips shown before folding the rest behind "+N more", so the row shared with other badges stays readable. */
const MAX_VISIBLE_CHIPS = 2;

const { t } = useI18nTyped();

/** Failing judges sort first, so three keep the verdict in view without overflowing a drawer header. */
const MAX_VISIBLE_RUN_CHIPS = 3;

const props = defineProps<{
  /** Picks the `_llm_scores` column matched: `span_id` for "span", `trace_id` for "trace". */
  scope: TraceScoreScope;
  /** The span or trace id the scores were recorded against. */
  targetId: string;
  /** Lower bound of the search window; the upper bound is "now", since scores land well after the trace. */
  startTimeUs: number;
  /** The trace header: only whole-run scores, failing first, with full judge names. */
  run?: boolean;
  /** Matches the 1.1875rem count chips of a fixed-height subtitle band. */
  dense?: boolean;
  /** Overrides how many chips show before "+N more", for a header with less room. */
  maxVisible?: number;
}>();

const { chips: loaded, loading, failed, load } = useTraceScoreChips();

const chips = computed(() =>
  props.run
    ? loaded.value
        .filter((chip) => chip.scope === "trace")
        .sort((a, b) => Number(!!b.failing) - Number(!!a.failing))
    : loaded.value,
);
const maxVisible = computed(
  () => props.maxVisible ?? (props.run ? MAX_VISIBLE_RUN_CHIPS : MAX_VISIBLE_CHIPS),
);
const visibleChips = computed(() => chips.value.slice(0, maxVisible.value));
const overflowCount = computed(() => Math.max(0, chips.value.length - maxVisible.value));

watch(
  () => [props.scope, props.targetId, props.startTimeUs] as const,
  ([scope, targetId, startTimeUs]) => {
    void load(scope, targetId, startTimeUs);
  },
  { immediate: true },
);

/** Lets a caller that just recorded a score refresh the chips without waiting for props to change. */
function refresh() {
  void load(props.scope, props.targetId, props.startTimeUs);
}

defineExpose({ refresh });
</script>
