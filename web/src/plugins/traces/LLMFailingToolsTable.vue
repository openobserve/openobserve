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
  <LLMPanelCard
    :title="t(panel.titleKey)"
    :partial-reasons="partialReasons"
    data-test="llm-failing-tools"
  >
    <!-- An empty panel draws as an empty dashboard panel does. Only a whole answer can say that there is nothing. -->
    <OEmptyState
      v-if="isEmpty && !partialReasons"
      size="inline"
      icon="bar-chart"
      :title="t('aiObservability.panels.failingTools.empty')"
      :backdrop="false"
      data-test="llm-failing-tools-empty"
    />
    <OTable
      v-else-if="!isEmpty"
      :data="rows"
      :columns="columns"
      row-key="tool"
      :loading="loading"
      :loading-reset-key="viewKey()"
      :show-global-filter="false"
      :fill-height="false"
      pagination="none"
      :empty-message="
        failed
          ? t('aiObservability.panels.failingTools.loadFailed')
          : !shown
            ? t('emptyState.searchCancelled.title')
            : t('aiObservability.panels.failingTools.empty')
      "
      data-test="llm-failing-tools-table"
      @row-click="onRowClick"
    >
      <template #cell-tool="{ value }">
        <span class="text-error-600 truncate">{{ value }}</span>
      </template>
      <template #cell-rate="{ row }">
        {{ row.calls ? `${((100 * row.failures) / row.calls).toFixed(0)}%` : "—" }}
      </template>
      <template #cell-last="{ value }">
        <OTimeCell
          :value="value ? Number(value) : null"
          mode="absolute"
          :format="LLM_EVENT_TIME_FORMAT"
          :timezone="timezone"
        />
      </template>
    </OTable>
  </LLMPanelCard>
</template>

<script lang="ts" setup>
import { computed, watch } from "vue";
import { useStore } from "vuex";
import { useI18nTyped } from "@/types/i18n";
import OTable from "@/lib/core/Table/OTable.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import LLMPanelCard from "./LLMPanelCard.vue";
import { renderPanelSql, type LLMPanelDef } from "./config/llmInsightsPanels";
import type { InsightsView } from "./composables/useInsightsLoad";
import { useShownAnswer } from "./composables/useShownAnswer";
import { panelTableCache } from "./llmInsightsCache";
import type { LLMPanelDrill } from "./llmInsightsDrill";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import { LLM_EVENT_TIME_FORMAT } from "@/utils/llmUtils";

const props = defineProps<{
  panel: LLMPanelDef;
  /** What the page asks this table for. */
  view: InsightsView;
}>();
const emit = defineEmits<{
  (e: "drill", drill: LLMPanelDrill): void;
  (e: "empty", empty: boolean): void;
}>();

const { t } = useI18nTyped();
const store = useStore();
const timezone = computed(() => store.state.timezone || "UTC");
const { shown, loading, load, viewKey } = useShownAnswer<InsightsView, any[]>(panelTableCache);

const rows = computed(() => shown.value?.answer ?? []);
const partialReasons = computed(() => shown.value?.partialReasons ?? null);
const failed = computed(() => shown.value?.answer === null);
// Nothing to list: the card shrinks to its header so a healthy window costs no space.
const isEmpty = computed(() => !loading.value && shown.value?.answer?.length === 0);
watch(isEmpty, (empty) => emit("empty", empty), { immediate: true });

const columns: OTableColumnDef[] = [
  {
    id: "tool",
    header: t("aiObservability.panels.failingTools.columns.tool"),
    accessorKey: "tool",
    meta: { align: "left", flex: true },
  },
  {
    id: "failures",
    header: t("aiObservability.panels.failingTools.columns.failures"),
    accessorKey: "failures",
    size: COL.count,
    meta: { align: "right" },
  },
  {
    id: "rate",
    header: t("aiObservability.panels.failingTools.columns.rate"),
    size: COL.count,
    meta: { align: "right" },
  },
  {
    id: "traces",
    header: t("aiObservability.panels.failingTools.columns.traces"),
    accessorKey: "traces",
    size: COL.count,
    meta: { align: "right" },
  },
  {
    id: "last",
    header: t("aiObservability.panels.failingTools.columns.last"),
    accessorKey: "last_failed",
    size: COL.eventTime,
    meta: { align: "left" },
  },
];

function onRowClick(row: any) {
  if (!shown.value) return;
  emit("drill", {
    panel: props.panel,
    series: String(row.tool ?? ""),
    atMicros: null,
    view: shown.value.view,
  });
}

watch(
  () => props.view,
  (view) => {
    if (!view.stream || !view.startTime || !view.endTime) return;
    const sql = renderPanelSql(props.panel.query.sql, {
      stream: view.stream,
      startTime: view.startTime,
      endTime: view.endTime,
      interval: "",
      agentFilter: view.scope,
    });
    void load(view, `${props.panel.id}::${view.cacheKey}`, (run) => run(sql));
  },
  { immediate: true },
);
</script>
