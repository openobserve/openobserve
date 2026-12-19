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
    data-test="ai-sessions"
    :title="t('aiObservability.nav.sessions')"
    icon="forum"
    :date-state="dateState"
    :last-run-at="sessionsLastRunAt"
    :is-loading="isLoading"
    :cancellable="true"
    @date-change="onDateChange"
    @refresh="refresh"
    @cancel="cancel"
  >
    <SessionsList
      ref="sessionsRef"
      :stream-name="streamName"
      :start-time="timeRange.startTime"
      :end-time="timeRange.endTime"
      :range-key="rangeKey"
      :detail-route-name="detailRouteName"
      class="min-h-0 flex-1"
    />
  </AiPageShell>
</template>

<script setup lang="ts">
import { computed, ref, nextTick } from "vue";
import { useI18nTyped } from "@/types/i18n";
import AiPageShell from "@/enterprise/components/AIObservability/AiPageShell.vue";
import SessionsList from "@/plugins/traces/SessionsList.vue";
import { useAiDateController } from "@/enterprise/composables/useAiDateController";
import { useChildRefresh } from "@/enterprise/composables/useChildRefresh";

defineOptions({ name: "AISessionsPage" });

const { t } = useI18nTyped();

// The AI shell registers `aiSessionDetails` ungated, like Sessions itself.
const detailRouteName = "aiSessionDetails";

// Sessions syncs its date to the URL so deep-links reproduce the exact view.
const {
  dateState,
  timeRange,
  applyRelative,
  onDateChange: onDateStateChange,
  writeToUrl,
  selectionKey,
  DEFAULT_RELATIVE,
} = useAiDateController();

const rangeKey = computed(() => selectionKey());

const streamName = ref("");
const sessionsRef = ref<any>(null);

// Loading starts at the click, covering the relative-window re-anchor before the list load starts.
const {
  lastRunAt: sessionsLastRunAt,
  isLoading,
  refresh,
  cancel,
} = useChildRefresh(sessionsRef, {
  onBeforeRefresh: () => {
    if (dateState.value.valueType === "relative") {
      applyRelative(dateState.value.relativeTimePeriod ?? DEFAULT_RELATIVE);
      writeToUrl();
    }
  },
  // Sessions hands SessionsList an explicit re-anchored window after nextTick
  // (its prior refresh call), rather than relying on the bare no-arg default.
  invokeRefresh: async () => {
    await nextTick();
    await sessionsRef.value?.refresh?.(timeRange.value.startTime, timeRange.value.endTime);
  },
});

async function onDateChange(value: any) {
  // Date state + URL sync is owned by useAiDateController; the page then re-fetches
  // the list with the resolved window.
  onDateStateChange(value);
  await nextTick();
  // DateTime replays its window on every mount; only a user's own pick re-fetches and re-decides an auto mode, so a back-navigation keeps the cached list.
  const userPicked = value?.userChangedValue === true;
  sessionsRef.value?.refresh?.(
    timeRange.value.startTime,
    timeRange.value.endTime,
    userPicked,
    userPicked,
  );
}
</script>
