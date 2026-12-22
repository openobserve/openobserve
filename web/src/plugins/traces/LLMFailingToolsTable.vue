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
    <!-- An empty panel draws as an empty dashboard panel does. -->
    <OEmptyState
      v-if="isEmpty"
      size="inline"
      icon="bar-chart"
      :title="t('aiObservability.panels.failingTools.empty')"
      :backdrop="false"
      data-test="llm-failing-tools-empty"
    />
    <OTable
      v-else
      :data="rows"
      :columns="columns"
      row-key="tool"
      :loading="loading"
      :show-global-filter="false"
      :fill-height="false"
      pagination="none"
      :empty-message="
        failed
          ? t('aiObservability.panels.failingTools.loadFailed')
          : cancelled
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
import { computed, onUnmounted, ref, watch } from "vue";
import { useStore } from "vuex";
import { useI18nTyped } from "@/types/i18n";
import OTable from "@/lib/core/Table/OTable.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import LLMPanelCard from "./LLMPanelCard.vue";
import { renderPanelSql, type LLMPanelDef } from "./config/llmInsightsPanels";
import { useLLMStreamQuery } from "./composables/useLLMStreamQuery";
import { panelTableCache, selectionKey } from "./llmInsightsCache";
import { useAiOnCancel } from "@/enterprise/composables/useAiCancelView";
import type { LLMPanelDrill } from "./llmInsightsDrill";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import { LLM_EVENT_TIME_FORMAT } from "@/utils/llmUtils";

const props = defineProps<{
  panel: LLMPanelDef;
  streamName: string;
  startTime: number;
  endTime: number;
  /** Bare scope predicate (agent + search); "" for all. */
  agentFilter?: string;
  refreshKey?: number;
}>();
const emit = defineEmits<{
  (e: "drill", drill: LLMPanelDrill): void;
  (e: "empty", empty: boolean): void;
}>();

const { t } = useI18nTyped();
const store = useStore();
const timezone = computed(() => store.state.timezone || "UTC");
const { executeQuery, cancelAll } = useLLMStreamQuery({ cancelOnServer: true });

const rows = ref<any[]>([]);
const loading = ref(false);
const failed = ref(false);
const partialReasons = ref<string[] | null>(null);
// A Cancel before this selection's first answer leaves nothing known, which is not "no failing tools".
const cancelled = ref(false);
let landed = false;
let lastSpan = 0;
// Nothing to list: the card shrinks to its header so a healthy window costs no space.
const isEmpty = computed(
  () => !loading.value && !failed.value && !cancelled.value && rows.value.length === 0,
);
watch(isEmpty, (empty) => emit("empty", empty), { immediate: true });
let seq = 0;
let lastRefreshKey = props.refreshKey;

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
  emit("drill", { panel: props.panel, series: String(row.tool ?? ""), atMicros: null });
}

async function load() {
  if (seq > 0) cancelAll();
  const mine = ++seq;
  const forced = props.refreshKey !== lastRefreshKey;
  lastRefreshKey = props.refreshKey;
  if (!props.streamName || !props.startTime || !props.endTime) return;
  // Only a refresh keeps the selection; Cancel must not leave another one's rows on this one.
  const span = props.endTime - props.startTime;
  if (!forced || span !== lastSpan) landed = false;
  lastSpan = span;
  const orgId = store.state.selectedOrganization?.identifier ?? "";
  const ck = `${props.panel.id}::${selectionKey(orgId, props.streamName, props.agentFilter ?? "", props.startTime, props.endTime)}`;
  const cached = !forced ? panelTableCache.get(ck) : undefined;
  if (cached !== undefined) {
    rows.value = cached;
    partialReasons.value = null;
    landed = true;
    loading.value = false;
    failed.value = false;
    cancelled.value = false;
    return;
  }
  const cacheGen = panelTableCache.getGeneration();
  loading.value = true;
  cancelled.value = false;
  try {
    const sql = renderPanelSql(props.panel.query.sql, {
      stream: props.streamName,
      startTime: props.startTime,
      endTime: props.endTime,
      interval: "",
      agentFilter: props.agentFilter,
    });
    let reasons: string[] | null = null;
    const hits = (await executeQuery(sql, props.startTime, props.endTime, "traces", {
      onIncomplete: (why) => (reasons = why),
    })) as any[];
    if (mine !== seq) return;
    if (!reasons) panelTableCache.set(ck, hits, cacheGen);
    rows.value = hits;
    partialReasons.value = reasons;
    failed.value = false;
    landed = true;
  } catch (e) {
    if (mine !== seq) return;
    rows.value = [];
    partialReasons.value = null;
    failed.value = true;
    landed = true;
    console.error(`[LLM panel ${props.panel.id}] fetch error`, e);
  } finally {
    if (mine === seq) loading.value = false;
  }
}

watch(
  () => [props.streamName, props.startTime, props.endTime, props.agentFilter, props.refreshKey],
  load,
  { immediate: true },
);
onUnmounted(() => {
  seq++;
  cancelAll();
});
// The page's Cancel keeps the rows already shown.
useAiOnCancel(() => {
  seq++;
  cancelAll();
  if (loading.value && !landed) {
    rows.value = [];
    partialReasons.value = null;
    failed.value = false;
    cancelled.value = true;
  }
  loading.value = false;
});

defineExpose({ load });
</script>
