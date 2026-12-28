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

<!-- Insights › Models: which model or provider is slow, failing or expensive, over model-call spans. -->
<template>
  <div class="flex flex-col gap-2.5 pt-2.5" data-test="llm-insights-tab-models">
    <LLMTabState
      v-if="tabState"
      :kind="tabState"
      :attributes="missing.join(', ')"
      :description="stateDescription"
      @retry="reload"
    />
    <template v-else-if="streamCols">
      <div class="text-2xs text-text-secondary" data-test="llm-insights-tab-models-coverage">
        <OSkeleton v-if="!coverageText" type="text" class="h-3 w-[40%]" />
        <template v-else>{{ coverageText }}</template>
      </div>
      <div class="grid grid-cols-1 gap-2.5 xl:grid-cols-2">
        <LLMTabTable
          class="xl:col-span-2"
          :title="t('llmInsightsTabs.models.table.title')"
          :sql="tableSql"
          :columns="modelColumns"
          row-key="key"
          :start-time="startTime"
          :end-time="endTime"
          :empty-text="t('llmInsightsTabs.models.table.empty')"
          :map-rows="(hits) => toModelRows(hits, streamCols!)"
          data-test="llm-insights-models-table"
          @row-click="onModelRow"
        >
          <template #cell-model="{ row }">
            <span class="flex min-w-0 flex-col">
              <span class="text-text-body truncate">{{ row.model }}</span>
              <span v-if="row.provider" class="text-text-secondary text-2xs truncate">{{
                row.provider
              }}</span>
            </span>
          </template>
          <template #cell-errorRate="{ row }">{{ formatPercent(row.errorRate) }}</template>
          <template #cell-p50="{ row }">{{ formatMicros(row.p50) }}</template>
          <template #cell-p95="{ row }">{{ formatMicros(row.p95) }}</template>
          <template #cell-ttftP95="{ row }">{{ formatMicros(row.ttftP95) }}</template>
          <template #cell-inputTokens="{ row }">{{ formatTokens(row.inputTokens) }}</template>
          <template #cell-outputTokens="{ row }">{{ formatTokens(row.outputTokens) }}</template>
          <template #cell-cacheShare="{ row }">{{ formatPercent(row.cacheShare) }}</template>
          <template #cell-cost="{ row }">
            <LLMCostCell
              :cost="row.cost"
              :tokens="row.tokens"
              :unpriced-tokens="row.unpriced"
              :unpriced-models="[row.model]"
              scope="row"
              :stream="stream"
              :time-window="{ start: startTime, end: endTime }"
              :status-tracked="streamCols!.has('gen_ai_usage_cost_status')"
            />
          </template>
          <template #cell-costPerRequest="{ row }">{{
            row.costPerRequest === undefined ? NO_VALUE : `$${formatCost(row.costPerRequest)}`
          }}</template>
          <template #cell-lastSeen="{ row }">
            <OTimeCell
              :value="row.lastSeen || null"
              mode="absolute"
              :format="LLM_EVENT_TIME_FORMAT"
              :timezone="timezone"
            />
          </template>
          <template #footer>{{ t("llmInsightsTabs.models.table.footer") }}</template>
        </LLMTabTable>

        <LLMSchemaPanel
          :panel="MODELS_REQUESTS_PANEL"
          :stream-name="stream"
          :start-time="startTime"
          :end-time="endTime"
          :agent-filter="scope"
          :dashboard-id="dashboardId"
          :folder-id="folderId"
          @drill="(d) => emit('drill', d)"
        />

        <!-- Keyed by percentile so each variant restores its own cached result. -->
        <LLMSchemaPanel
          :key="latency"
          :panel="MODELS_LATENCY_PANELS[latency]"
          :stream-name="stream"
          :start-time="startTime"
          :end-time="endTime"
          :agent-filter="scope"
          :dashboard-id="dashboardId"
          :folder-id="folderId"
          @drill="(d) => emit('drill', d)"
        >
          <template #actions>
            <OToggleGroup
              :aria-label="t('llmInsightsTabs.models.latencyLabel')"
              data-test="llm-insights-models-latency"
              :model-value="latency"
              @update:model-value="(v) => (latency = v as LatencyPercentile)"
            >
              <OToggleGroupItem
                v-for="p in LATENCY_PERCENTILES"
                :key="p"
                :value="p"
                size="sm"
                :data-test="`llm-insights-models-latency-${p}`"
              >
                {{ p }}
              </OToggleGroupItem>
            </OToggleGroup>
          </template>
        </LLMSchemaPanel>

        <LLMSchemaPanel
          v-if="ttftPanel"
          :panel="ttftPanel"
          :stream-name="stream"
          :start-time="startTime"
          :end-time="endTime"
          :agent-filter="scope"
          :dashboard-id="dashboardId"
          :folder-id="folderId"
          @drill="(d) => emit('drill', d)"
        />

        <LLMTabTable
          :title="t('llmInsightsTabs.models.errors.title')"
          :sql="errorsSql"
          :columns="errorColumns"
          row-key="key"
          :start-time="startTime"
          :end-time="endTime"
          :empty-text="t('llmInsightsTabs.models.errors.empty')"
          :map-rows="toModelErrorRows"
          data-test="llm-insights-models-errors"
          @row-click="onErrorRow"
        >
          <template #cell-label="{ row }">
            <code v-if="row.byType" class="truncate font-mono">{{ row.label }}</code>
            <span v-else-if="row.label" class="truncate">{{ row.label }}</span>
            <span v-else class="text-text-secondary italic">{{
              t("llmInsightsTabs.common.notReported")
            }}</span>
          </template>
          <template #cell-lastSeen="{ row }">
            <OTimeCell
              :value="row.lastSeen || null"
              mode="absolute"
              :format="LLM_EVENT_TIME_FORMAT"
              :timezone="timezone"
            />
          </template>
        </LLMTabTable>

        <LLMTabTable
          v-if="routingSql"
          :title="t('llmInsightsTabs.models.routing.title')"
          :subtitle="t('llmInsightsTabs.models.routing.subtitle')"
          :sql="routingSql"
          :columns="routeColumns"
          row-key="key"
          :start-time="startTime"
          :end-time="endTime"
          :empty-text="t('llmInsightsTabs.models.routing.empty')"
          :map-rows="toModelRouteRows"
          data-test="llm-insights-models-routing"
          @row-click="onRouteRow"
        >
          <template #cell-requested="{ row }">
            <code class="truncate font-mono">{{ row.requested }}</code>
          </template>
          <template #cell-answered="{ row }">
            <code class="truncate font-mono">{{ row.answered }}</code>
          </template>
          <template #cell-share="{ row }">{{ formatPercent(row.share) }}</template>
          <template #cell-lastSeen="{ row }">
            <OTimeCell
              :value="row.lastSeen || null"
              mode="absolute"
              :format="LLM_EVENT_TIME_FORMAT"
              :timezone="timezone"
            />
          </template>
          <template #footer>{{ t("llmInsightsTabs.models.routing.footer") }}</template>
        </LLMTabTable>
      </div>
    </template>
    <template v-else>
      <OSkeleton type="text" class="h-3 w-[40%]" />
      <div class="grid grid-cols-1 gap-2.5 xl:grid-cols-2">
        <OSkeleton type="rect" class="h-64 xl:col-span-2" />
        <OSkeleton type="rect" class="h-64" />
        <OSkeleton type="rect" class="h-64" />
      </div>
    </template>
  </div>
</template>

<script lang="ts" setup>
import { computed, ref } from "vue";
import { useStore } from "vuex";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { formatCost, formatTokens, LLM_EVENT_TIME_FORMAT } from "@/utils/llmUtils";
import LLMTabTable from "./LLMTabTable.vue";
import LLMTabState from "./LLMTabState.vue";
import LLMSchemaPanel from "./LLMSchemaPanel.vue";
import LLMCostCell from "./LLMCostCell.vue";
import { useStreamColumns } from "./composables/useStreamColumns";
import { useTabCoverage } from "./composables/useTabCoverage";
import type { LLMPanelDrill } from "./llmInsightsDrill";
import type { TabRowDrill } from "./llmInsightsTabs";
import {
  failureSql,
  formatMicros,
  formatPercent,
  LATENCY_PERCENTILES,
  missingAttributes,
  modelErrorSpanSql,
  modelErrorsSql,
  modelRouteSpanSql,
  modelRoutingSql,
  modelRowSpanSql,
  MODELS_LATENCY_PANELS,
  MODELS_REQUESTS_PANEL,
  MODELS_REQUIRED,
  modelsCoverageSql,
  modelsTtftPanel,
  modelTableSql,
  NO_VALUE,
  toModelErrorRows,
  toModelRouteRows,
  toModelRows,
  toModelsCoverage,
  type LatencyPercentile,
  type ModelErrorRow,
  type ModelRouteRow,
  type ModelRow,
} from "./config/llmInsightsModelsPanels";

const props = defineProps<{
  stream: string;
  /** Bare scope predicate; "" for all. */
  scope: string;
  startTime: number;
  endTime: number;
  refreshKey: number;
  dashboardId: string;
  folderId: string;
}>();
const emit = defineEmits<{
  (e: "drill", d: LLMPanelDrill): void;
  (e: "rows", d: TabRowDrill): void;
  (e: "view-trace", traceId: string): void;
}>();

const { t } = useI18nTyped();
const store = useStore();
const timezone = computed(() => store.state.timezone || "UTC");

const {
  columns: streamCols,
  failed: schemaFailed,
  reload,
} = useStreamColumns(
  () => props.stream,
  () => props.refreshKey,
);
const missing = computed(() =>
  streamCols.value ? missingAttributes(MODELS_REQUIRED, streamCols.value) : [],
);
/** Null until the columns are known and complete, so no query names an absent column. */
const ready = computed(() => (streamCols.value && !missing.value.length ? streamCols.value : null));

const {
  coverage,
  error: coverageError,
  cancelled: coverageCancelled,
} = useTabCoverage({
  sql: () => ready.value && modelsCoverageSql(props.stream, props.scope, ready.value),
  startTime: () => props.startTime,
  endTime: () => props.endTime,
  version: () => streamCols.value,
  map: (hit) => toModelsCoverage(hit, ready.value!),
  label: "LLM Insights models",
});

const tabState = computed<"unset" | "empty" | "failed" | null>(() => {
  if (schemaFailed.value || coverageError.value) return "failed";
  if (missing.value.length) return "unset";
  return coverage.value?.spans === 0 ? "empty" : null;
});
const stateDescription = computed(() =>
  coverageError.value === "incomplete" ? t("llmInsightsTabs.common.incomplete") : undefined,
);

const count = (n: number) => n.toLocaleString();
const coverageText = computed(() => {
  if (coverageCancelled.value) return t("emptyState.searchCancelled.title");
  const c = coverage.value;
  if (!c) return "";
  return [
    t("llmInsightsTabs.models.coverage", { spans: count(c.spans), models: count(c.models) }),
    c.providers === undefined
      ? t("llmInsightsTabs.models.coverageNoProvider")
      : t("llmInsightsTabs.models.coverageProviders", { n: count(c.providers) }),
    c.ttftShare === undefined
      ? t("llmInsightsTabs.models.coverageNoTtft")
      : t("llmInsightsTabs.models.coverageTtft", { share: formatPercent(c.ttftShare) }),
  ].join(" · ");
});

const tableSql = computed(
  () => ready.value && modelTableSql(props.stream, props.scope, ready.value),
);
const errorsSql = computed(
  () => ready.value && modelErrorsSql(props.stream, props.scope, ready.value),
);
const routingSql = computed(
  () => ready.value && modelRoutingSql(props.stream, props.scope, ready.value),
);
const ttftPanel = computed(() => ready.value && modelsTtftPanel(ready.value));
const latency = ref<LatencyPercentile>("p95");

const measure = <R,>(
  id: keyof R & string,
  header: I18nText,
  size: number = COL.count,
): OTableColumnDef<R> => ({
  id,
  header,
  accessorKey: id,
  size,
  sortable: true,
  sortUndefined: "last",
  meta: { align: "right" },
});
const label = <R,>(id: keyof R & string, header: I18nText): OTableColumnDef<R> => ({
  id,
  header,
  accessorKey: id,
  sortable: true,
  meta: { align: "left", flex: true },
});
const lastSeen = <R,>(id: keyof R & string, header: I18nText): OTableColumnDef<R> => ({
  id,
  header,
  accessorKey: id,
  size: COL.eventTime,
  sortable: true,
  meta: { align: "left" },
});

const modelColumns: OTableColumnDef<ModelRow>[] = [
  label("model", t("llmInsightsTabs.models.columns.model")),
  measure("requests", t("llmInsightsTabs.models.columns.requests")),
  measure("errorRate", t("llmInsightsTabs.models.columns.errorRate")),
  measure("p50", t("llmInsightsTabs.models.columns.p50")),
  measure("p95", t("llmInsightsTabs.models.columns.p95")),
  measure("ttftP95", t("llmInsightsTabs.models.columns.ttft")),
  measure("inputTokens", t("llmInsightsTabs.models.columns.inputTokens")),
  measure("outputTokens", t("llmInsightsTabs.models.columns.outputTokens")),
  measure("cacheShare", t("llmInsightsTabs.models.columns.cacheShare")),
  measure("cost", t("llmInsightsTabs.models.columns.cost")),
  measure("costPerRequest", t("llmInsightsTabs.models.columns.costPerRequest")),
  lastSeen("lastSeen", t("llmInsightsTabs.models.columns.lastSeen")),
];
const errorColumns: OTableColumnDef<ModelErrorRow>[] = [
  label("model", t("llmInsightsTabs.models.errors.columns.model")),
  label("label", t("llmInsightsTabs.models.errors.columns.error")),
  measure("errors", t("llmInsightsTabs.models.errors.columns.errors")),
  measure("traces", t("llmInsightsTabs.models.errors.columns.traces")),
  lastSeen("lastSeen", t("llmInsightsTabs.models.errors.columns.lastSeen")),
];
const routeColumns: OTableColumnDef<ModelRouteRow>[] = [
  label("requested", t("llmInsightsTabs.models.routing.columns.requested")),
  label("answered", t("llmInsightsTabs.models.routing.columns.answered")),
  measure("requests", t("llmInsightsTabs.models.routing.columns.requests")),
  measure("share", t("llmInsightsTabs.models.routing.columns.share")),
  lastSeen("lastSeen", t("llmInsightsTabs.models.routing.columns.lastSeen")),
];

function onModelRow(row: ModelRow) {
  const cols = ready.value!;
  emit("rows", {
    spanSql: modelRowSpanSql(row, cols),
    spanErrorSql: failureSql(cols),
    title: row.provider
      ? t("llmInsightsTabs.models.drill.modelProvider", {
          model: row.model,
          provider: row.provider,
        })
      : t("llmInsightsTabs.models.drill.model", { model: row.model }),
  });
}

function onErrorRow(row: ModelErrorRow) {
  const cols = ready.value!;
  emit("rows", {
    spanSql: modelErrorSpanSql(row, cols),
    spanErrorSql: failureSql(cols),
    title: t("llmInsightsTabs.models.drill.error", {
      model: row.model,
      error: row.label || t("llmInsightsTabs.common.notReported"),
    }),
  });
}

function onRouteRow(row: ModelRouteRow) {
  emit("rows", {
    spanSql: modelRouteSpanSql(row),
    spanErrorSql: failureSql(ready.value!),
    title: t("llmInsightsTabs.models.drill.route", {
      requested: row.requested,
      answered: row.answered,
    }),
  });
}
</script>
