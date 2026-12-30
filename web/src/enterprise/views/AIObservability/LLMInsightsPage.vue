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
  <AiPageShell
    data-test="ai-llm-insights"
    :title="t('aiObservability.nav.llmInsights')"
    icon="dashboard"
    :date-state="dateState"
    :last-run-at="dashboardLastRunAt"
    :is-loading="isLoading"
    cancellable
    :date-disabled="compareDateDisabled"
    :date-disabled-tooltip="t('aiObservability.versionCompare.datePickerDisabled')"
    :back="
      compareMode
        ? {
            label: t('aiObservability.nav.llmInsights'),
            onClick: exitCompare,
            dataTest: 'llm-insights-compare-back',
          }
        : undefined
    "
    @date-change="onDateChange"
    @refresh="refresh"
    @cancel="cancel"
  >
    <template v-if="compareMode" #title>
      <span class="truncate" data-test="llm-insights-compare-title">{{
        comparePair
          ? t("aiObservability.versionCompare.pageTitle", comparePair)
          : t("traces.lLMInsightsDashboard.compareEntry")
      }}</span>
    </template>
    <LLMInsightsDashboard
      ref="dashboardRef"
      :stream-name="streamName"
      :start-time="timeRange.startTime"
      :end-time="timeRange.endTime"
      :refresh-key="pageRefreshKey"
      :period="dateState.valueType === 'relative' ? dateState.relativeTimePeriod : null"
      class="min-h-0 flex-1"
    />
  </AiPageShell>
</template>

<script setup lang="ts">
import { ref, nextTick, computed } from "vue";
import { useI18nTyped } from "@/types/i18n";
import AiPageShell from "@/enterprise/components/AIObservability/AiPageShell.vue";
import LLMInsightsDashboard from "@/plugins/traces/LLMInsightsDashboard.vue";
import { useAiDateController } from "@/enterprise/composables/useAiDateController";
import { useChildRefresh } from "@/enterprise/composables/useChildRefresh";
import { clearInsightsCaches } from "@/plugins/traces/llmInsightsCache";

defineOptions({ name: "AILLMInsightsPage" });

const { t } = useI18nTyped();

// Shared with LLM Sessions and Quality; LLM Insights also syncs it to the URL for share links.
const {
  dateState,
  timeRange,
  applyRelative,
  onDateChange: onDateStateChange,
  writeToUrl,
  DEFAULT_RELATIVE,
} = useAiDateController();

const streamName = ref("");
const pageRefreshKey = ref(0);
const dashboardRef = ref<InstanceType<typeof LLMInsightsDashboard> | null>(null);

// Compare mode makes windows per-version (sinceRollout/manual align), so the
// page date-picker is disabled while those modes are active. sameWallClock
// keeps it enabled — the shared picker drives both arms in that mode. The
// dashboard exposes `compareDateDisabled` (see LLMInsightsDashboard's
// defineExpose); read it reactively via a computed since template refs aren't
// reactive to their exposed refs' inner value changes across re-renders.
const compareDateDisabled = computed(() => !!dashboardRef.value?.compareDateDisabled);
const compareMode = computed(() => !!dashboardRef.value?.compareMode);
const comparePair = computed<{ a: string; b: string } | null>(
  () => dashboardRef.value?.comparePair ?? null,
);
const exitCompare = () => dashboardRef.value?.exitCompareMode?.();

// Whole-page "last refresh" indicator (logs-style). The dashboard stamps
// `lastRunAt` when its KPI fetch settles and exposes its own `loading`; the
// composable ORs in a page-level `isRefreshing` so the button reads as loading
// from the moment of click (covering the relative-window re-anchor before the
// dashboard load starts), and as Cancel since the dashboard exposes `cancel`.
const {
  lastRunAt: dashboardLastRunAt,
  isLoading,
  refresh,
  cancel,
} = useChildRefresh(dashboardRef, {
  // Manual refresh: re-anchor a relative window to "now" so the data is
  // genuinely fresh (the absolute case keeps its explicit start/end), and mirror
  // the shifted bounds into the URL (keeping the `period` form) so a share-link
  // captured right after refresh points at the same data the user just saw.
  onBeforeRefresh: () => {
    // Clear caches before shifting timeRange so child watchers never hit stale entries during nextTick.
    clearInsightsCaches();
    pageRefreshKey.value++;
    if (dateState.value.valueType === "relative") {
      applyRelative(dateState.value.relativeTimePeriod ?? DEFAULT_RELATIVE);
      writeToUrl();
    }
  },
  // Hand the dashboard the explicit re-anchored window after nextTick (its prior
  // refresh call), rather than relying on the bare no-arg default.
  invokeRefresh: async () => {
    await nextTick();
    await dashboardRef.value?.refresh?.(timeRange.value.startTime, timeRange.value.endTime);
  },
});

async function onDateChange(value: any) {
  // Only a user's own date pick forces and re-decides an auto mode; DateTime's replay on mount must not bypass the caches.
  const userPicked = value?.userChangedValue === true;
  if (userPicked) {
    clearInsightsCaches();
    pageRefreshKey.value++;
  }
  onDateStateChange(value);
  await nextTick();
  dashboardRef.value?.refresh?.(
    timeRange.value.startTime,
    timeRange.value.endTime,
    userPicked,
    userPicked,
  );
}
</script>
