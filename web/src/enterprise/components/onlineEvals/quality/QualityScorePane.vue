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
  <section class="flex min-h-0 min-w-0 flex-1 flex-col" data-test="quality-score-pane">
    <OEmptyState
      v-if="!score && !loading"
      size="inline"
      :backdrop="false"
      class="flex-1"
      data-test="quality-score-pane-empty"
      :title="t('onlineEvals.quality.pane.noneSelected')"
    />
    <template v-else>
      <!-- While the scores page loads there is no score yet: the frame stays and each part shows a skeleton. -->
      <!-- The selected row shows the value, input and time, and the footer opens the target, so the header shows only the health and rule. -->
      <header
        class="border-border-default flex shrink-0 items-center gap-3 border-b px-3 py-2"
        data-test="quality-score-pane-header"
      >
        <div v-if="score" class="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <OTag
            v-if="score.unhealthy != null"
            type="qualityStatus"
            :value="score.unhealthy ? 'attention' : 'healthy'"
            :label="
              score.unhealthy
                ? t('onlineEvals.quality.pane.unhealthy')
                : t('onlineEvals.quality.pane.healthy')
            "
            data-test="quality-score-pane-health"
          />
          <span class="text-text-secondary text-xs" data-test="quality-score-pane-rule">{{
            thresholdLabel
              ? t("onlineEvals.quality.healthyIf", { rule: thresholdLabel })
              : t("onlineEvals.quality.pane.noThreshold")
          }}</span>
        </div>
        <div
          v-else
          class="flex min-w-0 flex-1 items-center gap-2"
          data-test="quality-score-pane-header-skeleton"
        >
          <OSkeleton type="text" class="h-5 w-20" />
          <OSkeleton type="text" class="h-3 w-32" />
        </div>
        <div class="flex shrink-0 items-center gap-1">
          <OButton
            variant="ghost"
            size="icon-sm"
            icon-left="chevron-left"
            :disabled="!canPrev"
            data-test="quality-score-pane-prev"
            @click="emit('prev')"
          >
            <OTooltip :content="t('onlineEvals.quality.pane.previous')" />
          </OButton>
          <OButton
            variant="ghost"
            size="icon-sm"
            icon-left="chevron-right"
            :disabled="!canNext"
            data-test="quality-score-pane-next"
            @click="emit('next')"
          >
            <OTooltip :content="t('onlineEvals.quality.pane.next')" />
          </OButton>
        </div>
      </header>

      <!-- Scrolls on a short window, so the reasoning never slides under the action bar. -->
      <div
        class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3"
        data-test="quality-score-pane-body"
      >
        <!-- Input and Output side by side, filling the pane; fullscreen takes both, as on the queue workbench. -->
        <div
          ref="ioContainer"
          class="[&:fullscreen]:bg-surface-base flex min-h-48 min-w-0 flex-1 flex-col gap-4 md:flex-row md:gap-3 [&:fullscreen]:p-4"
          data-test="quality-score-pane-io"
        >
          <ReviewContentBox
            class="min-w-0 md:flex-1"
            fill
            :label="t('aiObservability.queues.workbench.input')"
            :content="inputText"
            :loading="contentLoading"
            content-type="input"
            :instance-id="`quality-${score?.id}-input`"
            :empty-text="t('onlineEvals.quality.review.inputNotCaptured')"
            :fullscreen="fullscreenEl === ioContainer"
            @toggle-fullscreen="toggleIoFullscreen"
          />
          <ReviewContentBox
            class="min-w-0 md:flex-1"
            fill
            :label="t('aiObservability.queues.workbench.output')"
            :content="outputText"
            :loading="contentLoading"
            content-type="output"
            :instance-id="`quality-${score?.id}-output`"
            :empty-text="t('onlineEvals.quality.review.outputNotCaptured')"
            :fullscreen="fullscreenEl === ioContainer"
            @toggle-fullscreen="toggleIoFullscreen"
          />
        </div>
        <p
          v-if="fullTextUnavailable"
          class="text-text-secondary m-0 -mt-1.5 shrink-0 text-xs"
          data-test="quality-score-pane-full-unavailable"
        >
          {{ t("onlineEvals.quality.pane.fullTextUnavailable") }}
        </p>
        <OCollapsible
          v-model="reasoningOpen"
          variant="sidebar"
          class="border-border-default rounded-default shrink-0 overflow-hidden border"
          data-test="quality-score-pane-reasoning"
        >
          <template #trigger>
            <OIcon name="lightbulb-outline" size="xs" class="text-text-secondary shrink-0" />
            <span class="text-text-secondary text-xs font-semibold">{{
              t("onlineEvals.quality.pane.reasoning")
            }}</span>
          </template>
          <!-- Waits for the input and output too, so the reasoning never shows before what it judges. -->
          <div
            v-if="contentLoading"
            class="flex flex-col gap-2 px-3 pb-2"
            data-test="quality-score-pane-reasoning-skeleton"
          >
            <OSkeleton type="text" class="h-3 w-full" />
            <OSkeleton type="text" class="h-3 w-3/4" />
          </div>
          <p
            v-else-if="score?.reasoning"
            class="text-text-body m-0 max-h-40 overflow-y-auto px-3 pb-2 text-xs leading-relaxed whitespace-pre-wrap"
            data-test="quality-score-pane-reasoning-text"
          >
            {{ score.reasoning }}
          </p>
          <p
            v-else
            class="text-text-secondary m-0 px-3 pb-2 text-xs italic"
            data-test="quality-score-pane-no-reasoning"
          >
            {{ t("onlineEvals.quality.pane.noReasoning") }}
          </p>
        </OCollapsible>
      </div>

      <footer
        class="border-border-default flex shrink-0 flex-wrap items-center gap-2 border-t px-3 py-2"
        data-test="quality-score-pane-actions"
      >
        <template v-if="loading">
          <OSkeleton type="text" class="h-6 w-24" />
          <OSkeleton type="text" class="h-6 w-28" />
        </template>
        <OTooltip
          v-if="targetLocation && tracesLock.locked.value"
          :content="tracesLock.lockedReason.value"
        >
          <span class="inline-flex">
            <OButton
              variant="outline"
              size="xs"
              disabled
              data-test="quality-score-pane-open-target"
            >
              <template #icon-left>
                <OIcon
                  name="lock"
                  class="text-icon-locked"
                  size="sm"
                  data-test="quality-score-pane-open-target-lock"
                />
              </template>
              {{ t(`onlineEvals.quality.pane.open.${score?.targetScope}`) }}
            </OButton>
          </span>
        </OTooltip>
        <OButton
          v-else-if="targetLocation"
          variant="outline"
          size="xs"
          data-test="quality-score-pane-open-target"
          @click="openTarget"
        >
          {{ t(`onlineEvals.quality.pane.open.${score?.targetScope}`) }}
        </OButton>
        <OTooltip
          v-if="evaluatorLocation && tracesLock.locked.value"
          :content="tracesLock.lockedReason.value"
        >
          <span class="inline-flex">
            <OButton
              variant="outline"
              size="xs"
              disabled
              data-test="quality-score-pane-open-evaluator"
            >
              <template #icon-left>
                <OIcon
                  name="lock"
                  class="text-icon-locked"
                  size="sm"
                  data-test="quality-score-pane-open-evaluator-lock"
                />
              </template>
              {{ t("onlineEvals.quality.pane.evaluatorTrace") }}
            </OButton>
          </span>
        </OTooltip>
        <OButton
          v-else-if="evaluatorLocation"
          variant="outline"
          size="xs"
          data-test="quality-score-pane-open-evaluator"
          @click="openTraceDrawer('evaluator')"
        >
          {{ t("onlineEvals.quality.pane.evaluatorTrace") }}
        </OButton>
        <OButton
          v-if="score"
          variant="outline"
          size="xs"
          :disabled="!datasetTarget"
          focusable-unavailable
          data-test="quality-score-pane-add-to-dataset"
          @click="openDataset"
        >
          <template #unavailable-reason>{{ datasetBlockedReason }}</template>
          {{ t("onlineEvals.quality.pane.addToDataset") }}
          <OTooltip v-if="datasetBlockedReason" :content="datasetBlockedReason" />
        </OButton>
      </footer>
    </template>
    <!-- A drawer keeps the scope and selected score in place while traces open. -->
    <AiTraceDrawer
      v-model:open="traceDrawerOpen"
      v-model:view="traceDrawerView"
      :trace="drawerTrace"
      :evaluator="drawerEvaluator"
    >
      <template #footer>
        <div class="flex w-full items-center justify-end gap-2">
          <OButton
            variant="outline"
            size="sm"
            icon-left="chevron-left"
            :disabled="!canPrev"
            data-test="quality-trace-drawer-prev"
            @click="emit('prev')"
          >
            {{ t("aiTraceDrawer.previousScore") }}
          </OButton>
          <OButton
            variant="outline"
            size="sm"
            icon-right="chevron-right"
            :disabled="!canNext"
            data-test="quality-trace-drawer-next"
            @click="emit('next')"
          >
            {{ t("aiTraceDrawer.nextScore") }}
          </OButton>
        </div>
      </template>
    </AiTraceDrawer>
    <AddToDatasetDrawer
      v-if="drawerTarget"
      :open="drawerOpen"
      :org-id="orgId"
      :ref-type="drawerTarget.refType"
      :ref-id="drawerTarget.refId"
      :source-stream="drawerTarget.sourceStream"
      :ref-trace-start-time="drawerTarget.refTraceStartTime"
      @update:open="updateDrawerOpen"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useRouter, type RouteLocationRaw } from "vue-router";
import { useQuery } from "@tanstack/vue-query";
import { useI18nTyped } from "@/types/i18n";
import { useOrgId } from "@/composables/query/useOrgId";
import { toggleFullscreen } from "@/utils/dom";
import { toast } from "@/lib/feedback/Toast/useToast";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ReviewContentBox from "@/enterprise/views/AIObservability/ReviewContentBox.vue";
import AddToDatasetDrawer from "@/enterprise/components/AIObservability/AddToDatasetDrawer.vue";
import AiTraceDrawer from "@/plugins/traces/AiTraceDrawer.vue";
import type { QualityScore } from "@/services/online-evals.service";
import { judgeSpanQuery } from "@/services/online-evals.service.queries";
import { useLLMStreamQuery } from "@/plugins/traces/composables/useLLMStreamQuery";
import {
  evaluatorDrawerTrace,
  evaluatorTraceLink,
  targetDrawerTrace,
  targetLink,
} from "../utils/qualityFormat";
import { useScoreFullText } from "../composables/useScoreFullText";
import { useLicenseLock } from "@/composables/useFeatureLock";

const props = defineProps<{
  score: QualityScore | null;
  /** Threshold rule such as "≥ 0.7"; empty without a threshold. */
  thresholdLabel: string;
  canPrev: boolean;
  canNext: boolean;
  loading: boolean;
}>();

const emit = defineEmits<{
  (e: "prev"): void;
  (e: "next"): void;
}>();

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const tracesLock = useLicenseLock("traces");
// Survives score changes, so a folded reasoning stays folded while reading on.
const reasoningOpen = ref(true);

const targetLocation = computed(() => (props.score ? targetLink(props.score, orgId.value) : null));
const evaluatorLocation = computed(() =>
  props.score ? evaluatorTraceLink(props.score, orgId.value) : null,
);

interface DatasetTarget {
  refType: "trace" | "span";
  refId: string;
  sourceStream: string;
  refTraceStartTime: number;
}

// A dataset item is one trace or span read back from its stream, so sessions and scores without a stream cannot be added.
const datasetTarget = computed<DatasetTarget | null>(() => {
  const score = props.score;
  if (!score || score.targetScope === "session" || !score.sourceStream) return null;
  const refId =
    score.targetScope === "span"
      ? (score.spanId ?? score.targetId)
      : (score.traceId ?? score.targetId);
  if (!refId) return null;
  return {
    refType: score.targetScope,
    refId,
    sourceStream: score.sourceStream,
    refTraceStartTime: score.refTimestamp,
  };
});
const datasetBlockedReason = computed(() => {
  if (props.score?.targetScope === "session") return t("onlineEvals.quality.pane.datasetSession");
  if (props.score && !props.score.sourceStream)
    return t("onlineEvals.quality.pane.datasetNoStream");
  return "";
});

// Held from the click, so moving to another score while the drawer is open cannot change what is added.
const drawerTarget = ref<DatasetTarget | null>(null);
const drawerOpen = ref(false);

function openDataset() {
  if (!datasetTarget.value) return;
  drawerTarget.value = datasetTarget.value;
  drawerOpen.value = true;
}

function updateDrawerOpen(open: boolean) {
  drawerOpen.value = open;
  if (!open) drawerTarget.value = null;
}

// A side whose span the scorer did not record, or that cannot be read, keeps its preview.
const {
  fullText,
  loading: fullTextLoading,
  unavailable: fullTextUnavailable,
} = useScoreFullText(() => props.score, orgId);
// Skeletons while the scores page or the selected score's full text loads.
const contentLoading = computed(() => props.loading || fullTextLoading.value);
const inputText = computed(() => fullText.value.input || props.score?.inputPreview || "");
const outputText = computed(() => fullText.value.output || props.score?.outputPreview || "");

// Same tab: browser Back returns to this score through the page and score in the URL.
function navigate(location: RouteLocationRaw) {
  router.push(location).catch(() => {});
}

// The trace drawer follows the selected score, so Previous / Next step it too.
const traceDrawerOpen = ref(false);
const traceDrawerView = ref<"trace" | "evaluator">("trace");
const drawerTrace = computed(() => (props.score ? targetDrawerTrace(props.score) : null));
const evaluatorRun = computed(() => (props.score ? evaluatorDrawerTrace(props.score) : null));
// The run's trace holds every judge call; select the one that wrote this score.
const judgeSpanRunner = useLLMStreamQuery({ cancelOnServer: true });
const judgeSpan = useQuery(() => {
  const run = evaluatorRun.value;
  return Object.assign(
    judgeSpanQuery(
      orgId.value,
      run?.traceId ?? "",
      props.score?.id ?? "",
      run?.startTime ?? 0,
      run?.endTime ?? 0,
      judgeSpanRunner,
    ),
    {
      enabled:
        traceDrawerOpen.value && traceDrawerView.value === "evaluator" && !!orgId.value && !!run,
    },
  );
});
const drawerEvaluator = computed(() =>
  props.score ? evaluatorDrawerTrace(props.score, judgeSpan.data.value) : null,
);

function openTraceDrawer(view: "trace" | "evaluator") {
  traceDrawerView.value = view;
  traceDrawerOpen.value = true;
}

// Sessions (and scores without a stream) have no trace to show: open the page.
function openTarget() {
  if (drawerTrace.value) openTraceDrawer("trace");
  else if (targetLocation.value) navigate(targetLocation.value);
}

const ioContainer = ref<HTMLElement | null>(null);
const fullscreenEl = ref<Element | null>(null);
const syncFullscreen = () => (fullscreenEl.value = document.fullscreenElement);

function toggleIoFullscreen() {
  if (!ioContainer.value) return;
  void toggleFullscreen(ioContainer.value).catch(() => {
    toast({ variant: "error", message: t("aiObservability.queues.workbench.fullscreenError") });
  });
}

onMounted(() => document.addEventListener("fullscreenchange", syncFullscreen));
onBeforeUnmount(() => document.removeEventListener("fullscreenchange", syncFullscreen));
onBeforeUnmount(judgeSpanRunner.cancelAll);
</script>
