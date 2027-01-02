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

<!-- Insights › Cost & tokens: why a trace costs what it costs. Overview keeps the window totals. -->
<template>
  <div class="flex flex-col gap-2.5 pt-2.5" data-test="llm-insights-tab-cost">
    <LLMTabState
      v-if="tabState"
      :kind="tabState"
      :attributes="COST_ATTRIBUTES"
      :description="stateDescription"
      @retry="reload"
    />
    <template v-else-if="cc">
      <div
        class="text-2xs text-text-secondary flex flex-wrap items-center gap-x-1"
        data-test="llm-insights-tab-cost-coverage"
      >
        <OSkeleton v-if="!coverageText" type="text" class="h-3 w-[40%]" />
        <template v-else>
          <span>{{ coverageText }}</span>
          <router-link
            v-if="coverage && coverage.unpricedModels > 0"
            :to="pricingRoute"
            class="text-text-link hover:text-text-link-hover underline"
            data-test="llm-insights-tab-cost-add-pricing"
            >{{ t("llmInsightsTabs.cost.addPricing") }}</router-link
          >
        </template>
      </div>

      <KpiCardRow :columns="KPI_COUNT" data-test="llm-insights-tab-cost-kpis">
        <KpiCard
          v-for="tile in kpiTiles"
          :key="tile.id"
          :label="tile.label"
          :data-test="`llm-insights-tab-cost-kpi-${tile.id}`"
        >
          <template #value>
            <OSkeleton v-if="kpiLoading" type="text" class="h-6 w-[55%]" />
            <template v-else>
              <span class="text-text-secondary text-2xl leading-none font-bold">{{
                tile.value
              }}</span>
              <span
                v-if="tile.unit && tile.value !== NO_VALUE"
                class="text-compact text-text-secondary font-semibold"
                >{{ tile.unit }}</span
              >
            </template>
          </template>
        </KpiCard>
      </KpiCardRow>
      <span
        v-if="kpiError || kpiCancelled"
        class="text-2xs text-text-secondary"
        data-test="llm-insights-tab-cost-kpi-error"
        >{{
          kpiCancelled
            ? t("emptyState.searchCancelled.title")
            : kpiError === "incomplete"
              ? t("llmInsightsTabs.common.incomplete")
              : t("llmInsightsTabs.cost.kpi.loadFailed")
        }}</span
      >

      <div class="grid grid-cols-1 gap-2.5 xl:grid-cols-2">
        <LLMSchemaPanel
          :panel="COST_PER_TRACE_PANEL"
          :stream-name="stream"
          :start-time="startTime"
          :end-time="endTime"
          :agent-filter="scope"
          :dashboard-id="dashboardId"
          :folder-id="folderId"
          @drill="(d) => emit('drill', d)"
        />

        <div class="flex min-w-0 flex-col gap-1">
          <LLMSchemaPanel
            v-if="cache"
            :panel="cache"
            :stream-name="stream"
            :start-time="startTime"
            :end-time="endTime"
            :agent-filter="scope"
            :dashboard-id="dashboardId"
            :folder-id="folderId"
            @drill="(d) => emit('drill', d)"
          />
          <LLMPanelCard v-else :title="t('llmInsightsTabs.cost.panels.cache')">
            <div
              class="text-compact text-text-secondary p-3"
              data-test="llm-insights-tab-cost-cache-unset"
            >
              {{ t("llmInsightsTabs.cost.panels.cacheUnset") }}
            </div>
          </LLMPanelCard>
          <span
            v-if="kpis && kpis.netCacheImpact !== null"
            class="text-2xs text-text-secondary"
            data-test="llm-insights-tab-cost-net-cache"
            >{{
              t("llmInsightsTabs.cost.panels.netCacheImpact", {
                cost: signedCost(kpis.netCacheImpact),
              })
            }}</span
          >
        </div>

        <LLMTabTable
          class="xl:col-span-2"
          :title="t('llmInsightsTabs.cost.expensive.title')"
          :subtitle="t('llmInsightsTabs.cost.expensive.subtitle')"
          :sql="expensiveSql"
          :columns="expensiveColumns"
          row-key="traceId"
          :start-time="startTime"
          :end-time="endTime"
          :empty-text="t('llmInsightsTabs.cost.expensive.empty')"
          :map-rows="toExpensiveTraces"
          data-test="llm-insights-cost-expensive"
          @row-click="(row: ExpensiveTrace) => emit('view-trace', row.traceId)"
        >
          <template #cell-traceId="{ row }">
            <span class="truncate font-mono" :title="row.traceId">{{ shortId(row.traceId) }}</span>
          </template>
          <template #cell-agent="{ row }">
            <span v-if="row.agent" class="truncate">{{ row.agent }}</span>
            <span v-else class="text-text-secondary italic">{{
              t("llmInsightsTabs.common.notReported")
            }}</span>
          </template>
          <template #cell-models="{ row }">
            <span v-if="row.models > 1" class="truncate">{{
              t("llmInsightsTabs.cost.expensive.moreModels", {
                model: row.model,
                n: row.models - 1,
              })
            }}</span>
            <span v-else class="truncate">{{ row.model || NO_VALUE }}</span>
          </template>
          <template #cell-tokens="{ row }">{{
            row.tokens > 0 ? formatTokens(row.tokens) : NO_VALUE
          }}</template>
          <template #cell-cost="{ row }">
            <LLMCostCell
              :cost="row.cost"
              :tokens="row.tokens"
              :unpriced-tokens="row.unpriced"
              scope="trace"
              :stream="stream"
              :time-window="{ start: startTime, end: endTime }"
              :status-tracked="!!cc?.costStatus"
            />
          </template>
          <template #cell-durationUs="{ row }">{{ formatMicros(row.durationUs) }}</template>
          <template #cell-started="{ row }">
            <OTimeCell
              :value="row.started || null"
              mode="absolute"
              :format="LLM_EVENT_TIME_FORMAT"
              :timezone="timezone"
            />
          </template>
        </LLMTabTable>

        <LLMSchemaPanel
          :panel="CALLS_PER_TRACE_PANEL"
          :stream-name="stream"
          :start-time="startTime"
          :end-time="endTime"
          :agent-filter="scope"
          :dashboard-id="dashboardId"
          :folder-id="folderId"
          @drill="(d) => emit('drill', d)"
        />

        <LLMTabTable
          :title="t('llmInsightsTabs.cost.unpriced.title')"
          :subtitle="t('llmInsightsTabs.cost.unpriced.subtitle')"
          :sql="unpricedSql"
          :columns="unpricedColumns"
          row-key="model"
          :start-time="startTime"
          :end-time="endTime"
          :empty-text="t('llmInsightsTabs.cost.unpriced.empty')"
          :map-rows="toUnpricedModels"
          data-test="llm-insights-cost-unpriced"
          @row-click="onUnpricedRow"
        >
          <template #actions>
            <router-link
              :to="pricingRoute"
              class="text-2xs text-text-link hover:text-text-link-hover underline"
              data-test="llm-insights-cost-unpriced-add-pricing"
              >{{ t("llmInsightsTabs.cost.addPricing") }}</router-link
            >
          </template>
          <template #cell-tokens="{ row }">{{ formatTokens(row.tokens) }}</template>
          <template #cell-firstSeen="{ row }">
            <OTimeCell
              :value="row.firstSeen || null"
              mode="absolute"
              :format="LLM_EVENT_TIME_FORMAT"
              :timezone="timezone"
            />
          </template>
          <template #cell-lastSeen="{ row }">
            <OTimeCell
              :value="row.lastSeen || null"
              mode="absolute"
              :format="LLM_EVENT_TIME_FORMAT"
              :timezone="timezone"
            />
          </template>
          <template #footer>{{ t("llmInsightsTabs.cost.unpriced.note") }}</template>
        </LLMTabTable>
      </div>
      <span class="text-2xs text-text-secondary">{{ t("llmInsightsTabs.cost.note") }}</span>
    </template>
    <template v-else>
      <OSkeleton type="text" class="h-3 w-[40%]" />
      <KpiCardRow :columns="KPI_COUNT">
        <OSkeleton v-for="n in KPI_COUNT" :key="n" type="rect" class="h-16" />
      </KpiCardRow>
      <div class="grid grid-cols-1 gap-2.5 xl:grid-cols-2">
        <OSkeleton type="rect" class="h-64" />
        <OSkeleton type="rect" class="h-64" />
        <OSkeleton type="rect" class="h-64 xl:col-span-2" />
      </div>
    </template>
  </div>
</template>

<script lang="ts" setup>
import { computed } from "vue";
import { useStore } from "vuex";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import KpiCard from "@/components/common/KpiCard.vue";
import KpiCardRow from "@/components/common/KpiCardRow.vue";
import { formatCost, formatTokens, LLM_EVENT_TIME_FORMAT } from "@/utils/llmUtils";
import LLMTabTable from "./LLMTabTable.vue";
import LLMTabState from "./LLMTabState.vue";
import LLMSchemaPanel from "./LLMSchemaPanel.vue";
import LLMPanelCard from "./LLMPanelCard.vue";
import LLMCostCell from "./LLMCostCell.vue";
import { useStreamColumns } from "./composables/useStreamColumns";
import { useTabCoverage } from "./composables/useTabCoverage";
import type { LLMPanelDrill } from "./llmInsightsDrill";
import type { TabRowDrill } from "./llmInsightsTabs";
import { pricingGapsRoute } from "./llmDataTrust.utils";
import { formatMicros, formatPercent, NO_VALUE } from "./config/llmInsightsModelsPanels";
import {
  CALLS_PER_TRACE_PANEL,
  cachePanel,
  COST_PER_TRACE_PANEL,
} from "./config/llmInsightsCostPanels";
import {
  COST_ATTRIBUTES,
  costColumns,
  costCoverageSql,
  costKpiSql,
  expensiveTracesSql,
  toCostCoverage,
  toCostKpis,
  toExpensiveTraces,
  toUnpricedModels,
  unpricedModelsSql,
  unpricedSpanDrillSql,
  type ExpensiveTrace,
  type UnpricedModel,
} from "./llmInsightsCostTab";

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

const KPI_COUNT = 7;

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
/** Null while loading or when a required column is missing, so no query names an absent column. */
const cc = computed(() => (streamCols.value ? costColumns(streamCols.value) : null));

const {
  coverage,
  error: coverageError,
  cancelled: coverageCancelled,
} = useTabCoverage({
  sql: () => cc.value && costCoverageSql(props.stream, props.scope, cc.value),
  startTime: () => props.startTime,
  endTime: () => props.endTime,
  version: () => streamCols.value,
  map: toCostCoverage,
  label: "LLM Insights cost",
});
const {
  coverage: kpis,
  error: kpiError,
  cancelled: kpiCancelled,
} = useTabCoverage({
  sql: () => cc.value && costKpiSql(props.stream, props.scope, cc.value),
  startTime: () => props.startTime,
  endTime: () => props.endTime,
  version: () => streamCols.value,
  map: (hit) => toCostKpis(hit, cc.value!),
  label: "LLM Insights cost KPIs",
});

const tabState = computed<"unset" | "empty" | "failed" | null>(() => {
  if (schemaFailed.value || coverageError.value) return "failed";
  if (streamCols.value && !cc.value) return "unset";
  return coverage.value?.traces === 0 ? "empty" : null;
});
const stateDescription = computed(() =>
  coverageError.value === "incomplete" ? t("llmInsightsTabs.common.incomplete") : undefined,
);

const pricingRoute = computed(() =>
  pricingGapsRoute(props.stream, store.state.selectedOrganization?.identifier ?? "", {
    start: props.startTime,
    end: props.endTime,
  }),
);

const coverageText = computed(() => {
  if (coverageCancelled.value) return t("emptyState.searchCancelled.title");
  const c = coverage.value;
  if (!c) return "";
  return [
    t("llmInsightsTabs.cost.coverage", { n: c.traces.toLocaleString() }),
    c.tokenCalls > 0
      ? t("llmInsightsTabs.cost.coveragePriced", {
          share: formatPercent((100 * c.pricedCalls) / c.tokenCalls),
        })
      : "",
    c.unpricedModels > 0
      ? t("llmInsightsTabs.cost.coverageUnpriced", { n: c.unpricedModels.toLocaleString() })
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
});

const dollars = (v: number | null) => (v === null ? NO_VALUE : `$${formatCost(v)}`);
const tokens = (v: number | null) => (v === null ? NO_VALUE : formatTokens(Math.round(v)));
const share = (v: number | null) => (v === null ? NO_VALUE : formatPercent(100 * v));
/** A net cache impact below 0 is a saving. */
const signedCost = (v: number) => (v < 0 ? `−$${formatCost(-v)}` : `$${formatCost(v)}`);

// A failed or cancelled read leaves every tile "—": nothing was reported.
const kpiLoading = computed(() => !kpis.value && !kpiError.value && !kpiCancelled.value);
const kpiTiles = computed<Array<{ id: string; label: I18nText; value: string; unit?: I18nText }>>(
  () => {
    const k = kpis.value;
    return [
      {
        id: "cost-p50",
        label: t("llmInsightsTabs.cost.kpi.costP50"),
        value: dollars(k?.costP50 ?? null),
      },
      {
        id: "cost-p95",
        label: t("llmInsightsTabs.cost.kpi.costP95"),
        value: dollars(k?.costP95 ?? null),
      },
      {
        id: "tokens-p50",
        label: t("llmInsightsTabs.cost.kpi.tokensP50"),
        value: tokens(k?.tokensP50 ?? null),
      },
      {
        id: "tokens-p95",
        label: t("llmInsightsTabs.cost.kpi.tokensP95"),
        value: tokens(k?.tokensP95 ?? null),
      },
      {
        id: "cache-share",
        label: t("llmInsightsTabs.cost.kpi.cacheShare"),
        value: share(k?.cacheShare ?? null),
        unit: t("llmInsightsTabs.cost.kpi.ofInput"),
      },
      {
        id: "cache-savings",
        label: t("llmInsightsTabs.cost.kpi.cacheSavings"),
        value: dollars(k?.cacheSavings ?? null),
        unit: t("llmInsightsTabs.cost.kpi.reported"),
      },
      {
        id: "reasoning-share",
        label: t("llmInsightsTabs.cost.kpi.reasoningShare"),
        value: share(k?.reasoningShare ?? null),
        unit: t("llmInsightsTabs.cost.kpi.ofOutput"),
      },
    ];
  },
);

const cache = computed(() => cc.value && cachePanel(cc.value));
const expensiveSql = computed(
  () => cc.value && expensiveTracesSql(props.stream, props.scope, cc.value),
);
const unpricedSql = computed(
  () => cc.value && unpricedModelsSql(props.stream, props.scope, cc.value),
);

/** First and last four characters: enough to tell traces apart, the full id is in the tooltip. */
const shortId = (id: string) => (id.length > 12 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id);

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
  meta: { align: "right" },
});
const time = <R,>(id: keyof R & string, header: I18nText): OTableColumnDef<R> => ({
  id,
  header,
  accessorKey: id,
  size: COL.eventTime,
  sortable: true,
  meta: { align: "left" },
});

const expensiveColumns = computed<OTableColumnDef<ExpensiveTrace>[]>(() => [
  {
    id: "traceId",
    header: t("llmInsightsTabs.cost.expensive.columns.trace"),
    accessorKey: "traceId",
    size: COL.duration,
    meta: { align: "left" },
  },
  ...(cc.value?.agentName
    ? [
        {
          id: "agent",
          header: t("llmInsightsTabs.cost.expensive.columns.agent"),
          accessorKey: "agent",
          sortable: true,
          meta: { align: "left", flex: true },
        } satisfies OTableColumnDef<ExpensiveTrace>,
      ]
    : []),
  {
    id: "models",
    header: t("llmInsightsTabs.cost.expensive.columns.models"),
    accessorKey: "model",
    meta: { align: "left", flex: true },
  },
  measure("calls", t("llmInsightsTabs.cost.expensive.columns.calls")),
  measure("tokens", t("llmInsightsTabs.cost.expensive.columns.tokens")),
  measure("cost", t("llmInsightsTabs.cost.expensive.columns.cost"), COL.price),
  measure("durationUs", t("llmInsightsTabs.cost.expensive.columns.duration"), COL.duration),
  time("started", t("llmInsightsTabs.cost.expensive.columns.started")),
]);

const unpricedColumns: OTableColumnDef<UnpricedModel>[] = [
  {
    id: "model",
    header: t("llmInsightsTabs.cost.unpriced.columns.model"),
    accessorKey: "model",
    sortable: true,
    meta: { align: "left", flex: true },
  },
  measure("calls", t("llmInsightsTabs.cost.unpriced.columns.calls")),
  measure("tokens", t("llmInsightsTabs.cost.unpriced.columns.tokens")),
  time("firstSeen", t("llmInsightsTabs.cost.unpriced.columns.firstSeen")),
  time("lastSeen", t("llmInsightsTabs.cost.unpriced.columns.lastSeen")),
];

function onUnpricedRow(row: UnpricedModel) {
  emit("rows", {
    spanSql: unpricedSpanDrillSql(row.model, cc.value!),
    title: t("llmInsightsTabs.cost.unpriced.drill", { model: row.model }),
  });
}
</script>
