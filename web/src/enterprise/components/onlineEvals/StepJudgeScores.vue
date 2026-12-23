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

<!-- Only the step whose output the judges graded lists their scores: failing first with the reason, then the others; a failed lookup says so with Retry. -->
<template>
  <section
    v-if="scores.length || loadFailed || notScored"
    class="border-border-default flex max-h-[33vh] flex-col overflow-y-auto border-b"
    :aria-labelledby="titleId"
    data-test="step-judge-scores"
  >
    <h3
      :id="titleId"
      class="bg-surface-base text-text-heading px-page-edge sticky top-0 z-1 py-1.5 text-xs font-semibold"
    >
      {{ t("onlineEvals.traceScoreChip.forThisAnswer") }}
    </h3>
    <div v-if="loadFailed" class="px-page-edge pb-2">
      <ScoreLoadFailed
        data-test-prefix="step-judge-scores"
        :range-limited="rangeLimited"
        :configs="!failed"
        @retry="refresh"
      />
    </div>
    <div v-else-if="notScored" class="px-page-edge pb-2">
      <OTag
        type="metricChip"
        class="text-3xs bg-surface-base border-border-default h-5 border border-solid px-1.5"
        data-test="step-judge-scores-empty"
      >
        <span class="text-3xs text-text-secondary font-medium">{{
          t("traces.traceDetailsSidebar.notScoredYet")
        }}</span>
      </OTag>
    </div>
    <ul v-if="scores.length" class="px-page-edge divide-border-default divide-y pb-1.5">
      <li
        v-for="score in failingScores"
        :key="`${score.scope}:${score.spanId}:${score.key}`"
        class="flex flex-col gap-0.5 py-1.5"
        :data-test="`step-judge-score-failing-${score.key}`"
      >
        <div class="flex min-w-0 items-center gap-2 text-xs">
          <span class="text-status-warning-text min-w-0 truncate font-medium">{{
            score.label
          }}</span>
          <span class="text-text-body shrink-0 font-semibold tabular-nums">{{ score.value }}</span>
          <span v-if="score.threshold" class="text-text-secondary shrink-0">{{
            score.threshold
          }}</span>
          <span class="flex-1" />
          <OButton
            v-if="evaluatorHref(score)"
            variant="ghost"
            size="xs"
            icon-right="arrow-forward"
            class="shrink-0"
            :data-test="`step-judge-score-evaluator-${score.key}`"
            @click.stop="openEvaluator(score)"
          >
            {{ t("aiObservability.discovery.quality.openEvaluator") }}
          </OButton>
        </div>
        <ClampedReason v-if="score.reasoning" :text="score.reasoning" />
      </li>
    </ul>
    <div v-if="otherScores.length" class="px-page-edge flex flex-wrap gap-1 pb-2">
      <OTooltip
        v-for="score in otherScores"
        :key="`${score.scope}:${score.spanId}:${score.key}`"
        side="bottom"
        max-width="17.5rem"
        hoverable
        content-class="p-0!"
      >
        <OTag
          type="metricChip"
          class="text-3xs bg-surface-base border-border-default h-5.5 border border-s-[0.1875rem] border-solid px-1.5"
          :class="
            score.failing === null
              ? 'border-s-badge-default-ol-border'
              : 'border-s-badge-success-ol-border'
          "
          :data-test="`step-judge-score-${score.failing === null ? 'neutral' : 'passing'}-${score.key}`"
        >
          <span class="text-text-secondary me-0.75 font-medium">{{ score.label }}</span>
          <span class="text-text-body font-semibold">{{ score.value }}</span>
        </OTag>
        <template #content>
          <TraceScoreDetail :chip="score" class="w-58 px-3 py-2.25" />
        </template>
      </OTooltip>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, useId, watch } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useI18nTyped } from "@/types/i18n";
import ClampedReason from "./ClampedReason.vue";
import ScoreLoadFailed from "./ScoreLoadFailed.vue";
import TraceScoreDetail from "./TraceScoreDetail.vue";
import { useTraceScoreChips, type TraceScoreChip } from "./composables/useTraceScoreChips";
import { evaluatorTraceLink } from "./utils/qualityFormat";

const props = defineProps<{
  traceId: string;
  spanId: string;
  /** Lower bound of the search window; scores land well after the trace. */
  startTimeUs: number;
  /** Says "Not scored yet" on a step with no scores, where the user can annotate it. */
  showNotScored?: boolean;
}>();

const { t } = useI18nTyped();
const router = useRouter();
const store = useStore();
const titleId = useId();
const { chips, loading, failed, rangeLimited, configsFailed, load } = useTraceScoreChips();

// A run's score names the step it graded; a step's own score names the step itself.
const scores = computed(() =>
  chips.value.filter((chip) =>
    chip.scope === "trace" ? chip.outputSpanId === props.spanId : chip.spanId === props.spanId,
  ),
);
const loadFailed = computed(
  () => !loading.value && (failed.value || (configsFailed.value && scores.value.length > 0)),
);
const notScored = computed(
  () => !!props.showNotScored && !loading.value && !failed.value && scores.value.length === 0,
);
const failingScores = computed(() => scores.value.filter((score) => score.failing));
const otherScores = computed(() => scores.value.filter((score) => !score.failing));

function evaluatorHref(score: TraceScoreChip): string | null {
  if (!score.evaluatorTraceId || score.scoredAtUs === null) return null;
  const link = evaluatorTraceLink(
    { evaluatorTraceId: score.evaluatorTraceId, timestamp: score.scoredAtUs },
    store.state.selectedOrganization?.identifier ?? "",
  );
  return link ? router.resolve(link).href : null;
}

// A new tab keeps this trace and its selected step in place.
function openEvaluator(score: TraceScoreChip) {
  const href = evaluatorHref(score);
  if (href) window.open(href, "_blank", "noopener");
}

// The run's scores are read once per trace; selecting another step only filters them.
watch(
  () => [props.traceId, props.startTimeUs] as const,
  ([traceId, startTimeUs]) => {
    void load("trace", traceId, startTimeUs);
  },
  { immediate: true },
);

function refresh() {
  void load("trace", props.traceId, props.startTimeUs, true);
}

defineExpose({ refresh });
</script>
