<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<!-- Opens a trace in place so the AI page keeps its agent, version and time range. -->
<template>
  <ODrawer
    :open="open"
    side="right"
    :width="drawerWidth"
    bleed
    :title="title"
    data-test="ai-trace-drawer"
    @update:open="(v: boolean) => emit('update:open', v)"
  >
    <template #header-right>
      <div class="flex items-center gap-2">
        <div :id="actionsId" class="flex items-center" />
        <OToggleGroup
          v-if="hasEvaluator"
          mobile-dropdown
          :model-value="view"
          data-test="ai-trace-drawer-view"
          @update:model-value="(v) => (view = v === 'evaluator' ? 'evaluator' : 'trace')"
        >
          <OToggleGroupItem value="trace" size="sm" data-test="ai-trace-drawer-view-trace">
            {{ t("aiTraceDrawer.trace") }}
          </OToggleGroupItem>
          <OToggleGroupItem value="evaluator" size="sm" data-test="ai-trace-drawer-view-evaluator">
            {{ t("aiTraceDrawer.evaluatorTrace") }}
          </OToggleGroupItem>
        </OToggleGroup>
        <OButton
          variant="outline"
          :size="compactHeader ? 'icon-sm' : 'sm'"
          :aria-label="t('traces.openInTraces')"
          icon-left="open-in-new"
          data-test="ai-trace-drawer-open-in-traces"
          @click="traceRef?.handleExpandToFullView()"
        >
          <template v-if="!compactHeader">{{ t("traces.openInTraces") }}</template>
          <OTooltip v-else :content="t('traces.openInTraces')" />
        </OButton>
      </div>
    </template>

    <div class="flex h-full min-h-0 flex-col">
      <TraceDetails
        v-if="current"
        :key="`${current.stream}:${retryKey}`"
        ref="traceRef"
        mode="embedded"
        :trace-id-prop="current.traceId"
        :stream-name-prop="current.stream"
        own-stream-name
        :span-id-prop="current.spanId ?? ''"
        :span-list-prop="[]"
        :start-time-prop="current.startTime"
        :end-time-prop="current.endTime"
        :show-back-button="false"
        :show-timeline="true"
        :show-log-stream-selector="false"
        :show-share-button="false"
        :show-close-button="false"
        :show-expand-button="false"
        ai-actions
        :actions-target="isMobile ? '' : `#${actionsId}`"
        :compact-actions="compactHeader"
        :enable-correlation-links="true"
        :initial-timeline-expanded="false"
        class="h-full! min-h-0 flex-1"
      />
    </div>

    <template v-if="$slots.footer" #footer>
      <slot name="footer" />
    </template>
  </ODrawer>
</template>

<script lang="ts" setup>
import {
  computed,
  defineAsyncComponent,
  defineComponent,
  h,
  onBeforeUnmount,
  onMounted,
  ref,
  useId,
} from "vue";
import { useI18nTyped } from "@/types/i18n";
import useBreakpoint from "@/composables/useBreakpoint";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import type { AiDrawerTrace } from "./AiTraceDrawer.types";

const retryKey = ref(0);

const DrawerLoadingState = defineComponent({
  name: "AiTraceDrawerLoading",
  setup() {
    return () =>
      h(
        "div",
        {
          class: "flex h-full flex-col gap-3 p-4",
          "data-test": "ai-trace-drawer-loading",
        },
        [
          h(OSkeleton, { type: "rect", animation: "wave", class: "rounded-default h-8 w-56" }),
          h(
            "div",
            { class: "flex flex-col gap-2" },
            Array.from({ length: 8 }, (_, idx) =>
              h(OSkeleton, {
                key: idx,
                type: "rect",
                animation: "wave",
                class: "rounded-default h-7 w-full",
              }),
            ),
          ),
        ],
      );
  },
});

const DrawerErrorState = defineComponent({
  name: "AiTraceDrawerError",
  setup() {
    const { t: translate } = useI18nTyped();
    return () =>
      h(
        "div",
        {
          class: "flex h-full items-center justify-center p-6",
          "data-test": "ai-trace-drawer-error",
        },
        [
          h(OEmptyState, {
            size: "block",
            illustration: "broken-panel",
            variant: "error",
            title: translate("traces.sessionDetail.failedToLoad"),
            actionLabel: translate("traces.sessionDetail.retry"),
            actionIcon: "refresh",
            actionId: "retry",
            onAction: () => {
              retryKey.value++;
            },
          }),
        ],
      );
  },
});

// Loaded on first open: the trace view is heavy, and most visits open no trace.
const TraceDetails = defineAsyncComponent({
  loader: () => import("./TraceDetails.vue"),
  loadingComponent: DrawerLoadingState,
  errorComponent: DrawerErrorState,
  delay: 0,
});

const props = defineProps<{
  open: boolean;
  trace: AiDrawerTrace | null;
  /** The judge call that produced a score for `trace`. */
  evaluator?: AiDrawerTrace | null;
}>();
const emit = defineEmits<{ (e: "update:open", value: boolean): void }>();
/** Which of the two traces shows; it stays as the user steps through scores. */
const view = defineModel<"trace" | "evaluator">("view", { default: "trace" });

const { t } = useI18nTyped();
const traceRef = ref<{ handleExpandToFullView: () => void } | null>(null);
const hasEvaluator = computed(() => Boolean(props.evaluator && props.trace));
const { isMobile, isTablet } = useBreakpoint();
const drawerWidth = computed(() => (isMobile?.value ? 100 : isTablet?.value ? 85 : 70));
// Below 80rem the drawer is too narrow for labelled actions beside the title and the view toggle.
const WIDE_QUERY = "(min-width: 80rem)";
const wideMedia = typeof window !== "undefined" ? window.matchMedia?.(WIDE_QUERY) : undefined;
const wide = ref(wideMedia?.matches ?? true);
const onWideChange = (e: MediaQueryListEvent) => (wide.value = e.matches);
onMounted(() => wideMedia?.addEventListener?.("change", onWideChange));
onBeforeUnmount(() => wideMedia?.removeEventListener?.("change", onWideChange));
const compactHeader = computed(() => !wide.value);

const current = computed(() =>
  view.value === "evaluator" && props.evaluator ? props.evaluator : props.trace,
);
const actionsId = useId();
const title = computed(() =>
  t("aiTraceDrawer.title", { id: (current.value?.traceId ?? "").slice(0, 8) }),
);
</script>
