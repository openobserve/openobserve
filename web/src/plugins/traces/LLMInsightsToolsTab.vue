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

<!-- Insights › Tools: which tools are called, how often, how slow and how often failing. Loops stay in Agent behavior. -->
<template>
  <div class="flex flex-col gap-2.5 pt-2.5" data-test="llm-insights-tab-tools">
    <LLMTabState
      v-if="tabState"
      :kind="tabState"
      :attributes="missing.join(', ')"
      :description="stateDescription"
      @retry="reload"
    />
    <template v-else-if="streamCols">
      <div class="text-2xs text-text-secondary" data-test="llm-insights-tab-tools-coverage">
        <OSkeleton v-if="!coverageText" type="text" class="h-3 w-[40%]" />
        <template v-else>{{ coverageText }}</template>
      </div>
      <div class="grid grid-cols-1 gap-2.5 xl:grid-cols-2">
        <LLMTabTable
          class="xl:col-span-2"
          :title="t('llmInsightsTabs.tools.table.title')"
          :sql="tableSql"
          :columns="toolColumns"
          row-key="key"
          :start-time="startTime"
          :end-time="endTime"
          :empty-text="t('llmInsightsTabs.tools.table.empty')"
          :map-rows="toToolRows"
          data-test="llm-insights-tools-table"
          @row-click="onToolRow"
        >
          <template #actions>
            <OToggleGroup
              :aria-label="t('llmInsightsTabs.tools.kindLabel')"
              data-test="llm-insights-tools-kind"
              :model-value="kind"
              mobile-dropdown
              @update:model-value="(v) => (kind = v as ToolKindFilter)"
            >
              <OToggleGroupItem
                v-for="k in kindFilters"
                :key="k"
                :value="k"
                size="sm"
                :data-test="`llm-insights-tools-kind-${k}`"
              >
                {{ kindChip(k) }}
              </OToggleGroupItem>
            </OToggleGroup>
          </template>
          <template #cell-tool="{ row }">
            <span class="truncate font-mono">{{ row.tool }}</span>
          </template>
          <template #cell-kind="{ row }">
            <OBadge :variant="KIND_VARIANT[row.kind as ToolKind]" size="sm">{{
              t(`llmInsightsTabs.tools.kindTags.${row.kind as ToolKind}`)
            }}</OBadge>
          </template>
          <template #cell-failureRate="{ row }">{{ formatPercent(row.failureRate) }}</template>
          <template #cell-p50="{ row }">{{ formatMicros(row.p50) }}</template>
          <template #cell-p95="{ row }">{{ formatMicros(row.p95) }}</template>
          <template #cell-callsPerTrace="{ row }">{{
            t("llmInsightsTabs.tools.callsPerTraceValue", {
              mean: row.callsPerTrace.toFixed(1),
              max: row.maxPerTrace.toLocaleString(),
            })
          }}</template>
          <template #cell-lastFailure="{ row }">
            <OTimeCell
              :value="row.lastFailure ?? null"
              mode="absolute"
              :format="LLM_EVENT_TIME_FORMAT"
              :timezone="timezone"
            />
          </template>
          <template #footer>
            <span>{{ t("llmInsightsTabs.tools.table.footer") }}</span>
            <i18n-t
              v-if="behaviorRoute"
              keypath="llmInsightsTabs.tools.loopNote"
              tag="span"
              scope="global"
              data-test="llm-insights-tools-loop-note"
            >
              <template #link>
                <router-link
                  :to="behaviorRoute"
                  class="text-text-link hover:text-text-link-hover underline"
                  data-test="llm-insights-tools-agent-behavior"
                  >{{ t("llmInsightsTabs.tools.loopLink") }}</router-link
                >
              </template>
            </i18n-t>
          </template>
        </LLMTabTable>

        <LLMSchemaPanel
          :panel="panels!.calls"
          :stream-name="stream"
          :start-time="startTime"
          :end-time="endTime"
          :agent-filter="scope"
          :dashboard-id="dashboardId"
          :folder-id="folderId"
          @drill="(d) => emit('drill', d)"
        />
        <LLMSchemaPanel
          :panel="panels!.p95"
          :stream-name="stream"
          :start-time="startTime"
          :end-time="endTime"
          :agent-filter="scope"
          :dashboard-id="dashboardId"
          :folder-id="folderId"
          @drill="(d) => emit('drill', d)"
        />

        <LLMTabTable
          class="xl:col-span-2"
          :title="t('llmInsightsTabs.tools.failures.title')"
          :sql="failuresSql"
          :columns="failureColumns"
          row-key="key"
          :start-time="startTime"
          :end-time="endTime"
          :empty-text="t('llmInsightsTabs.tools.failures.empty')"
          :map-rows="toToolFailureRows"
          data-test="llm-insights-tools-failures"
          @row-click="onFailureRow"
        >
          <template #cell-tool="{ row }">
            <span class="truncate font-mono">{{ row.tool }}</span>
          </template>
          <template #cell-kind="{ row }">
            <OBadge :variant="KIND_VARIANT[row.kind as ToolKind]" size="sm">{{
              t(`llmInsightsTabs.tools.kindTags.${row.kind as ToolKind}`)
            }}</OBadge>
          </template>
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
import { useRouter } from "vue-router";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { LLM_EVENT_TIME_FORMAT } from "@/utils/llmUtils";
import { buildFeatureGateContext, checkFeatureAccess } from "@/utils/enterpriseFeatures";
import LLMTabTable from "./LLMTabTable.vue";
import LLMTabState from "./LLMTabState.vue";
import LLMSchemaPanel from "./LLMSchemaPanel.vue";
import { useStreamColumns } from "./composables/useStreamColumns";
import { useTabCoverage } from "./composables/useTabCoverage";
import type { LLMPanelDrill } from "./llmInsightsDrill";
import type { TabRowDrill } from "./llmInsightsTabs";
import {
  failureSql,
  formatMicros,
  formatPercent,
  missingAttributes,
} from "./config/llmInsightsModelsPanels";
import {
  TOOLS_REQUIRED,
  toolFailureSpanSql,
  toolFailuresSql,
  toolKinds,
  toolRowSpanSql,
  toolsCoverageSql,
  toolsPanels,
  toolTableSql,
  toToolFailureRows,
  toToolRows,
  toToolsCoverage,
  type ToolFailureRow,
  type ToolKind,
  type ToolKindFilter,
  type ToolRow,
} from "./config/llmInsightsToolsPanels";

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

const KIND_VARIANT: Record<ToolKind, BadgeVariant> = {
  mcp: "blue-soft",
  skill: "purple-soft",
  function: "default-soft",
};

const { t } = useI18nTyped();
const store = useStore();
const router = useRouter();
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
  streamCols.value ? missingAttributes(TOOLS_REQUIRED, streamCols.value) : [],
);
/** Null until the columns are known and complete, so no query names an absent column. */
const ready = computed(() => (streamCols.value && !missing.value.length ? streamCols.value : null));

const {
  coverage,
  error: coverageError,
  cancelled: coverageCancelled,
} = useTabCoverage({
  sql: () => ready.value && toolsCoverageSql(props.stream, props.scope, ready.value),
  startTime: () => props.startTime,
  endTime: () => props.endTime,
  version: () => streamCols.value,
  map: (hit) => toToolsCoverage(hit, ready.value!),
  label: "LLM Insights tools",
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
    t("llmInsightsTabs.tools.coverage", { spans: count(c.spans), tools: count(c.tools) }),
    c.mcpShare === undefined
      ? t("llmInsightsTabs.tools.coverageNoMcp")
      : t("llmInsightsTabs.tools.coverageMcp", { share: formatPercent(c.mcpShare) }),
    c.skillShare === undefined
      ? t("llmInsightsTabs.tools.coverageNoSkills")
      : t("llmInsightsTabs.tools.coverageSkills", { share: formatPercent(c.skillShare) }),
  ].join(" · ");
});

const kind = ref<ToolKindFilter>("all");
// A kind the stream cannot tell apart gets no chip.
const kindFilters = computed<ToolKindFilter[]>(() =>
  ready.value ? ["all", ...toolKinds(ready.value)] : ["all"],
);
const kindChip = (k: ToolKindFilter) => {
  const n = coverage.value?.toolsByKind[k];
  const label = t(`llmInsightsTabs.tools.kinds.${k}`);
  return n === undefined
    ? label
    : t("llmInsightsTabs.tools.kindChip", { kind: label, n: count(n) });
};

const tableSql = computed(
  () => ready.value && toolTableSql(props.stream, props.scope, ready.value, kind.value),
);
const failuresSql = computed(
  () => ready.value && toolFailuresSql(props.stream, props.scope, ready.value),
);
const panels = computed(() => ready.value && toolsPanels(ready.value));

// Agent behavior is gated by edition, so the link shows only where the page opens.
const behaviorRoute = computed(() =>
  router.hasRoute("aiAgentBehavior") &&
  checkFeatureAccess("agentBehavior", buildFeatureGateContext(store.state.zoConfig)).allowed
    ? {
        name: "aiAgentBehavior",
        query: { org_identifier: store.state.selectedOrganization?.identifier },
      }
    : null,
);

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
const fixed = <R,>(id: keyof R & string, header: I18nText, size: number): OTableColumnDef<R> => ({
  id,
  header,
  accessorKey: id,
  size,
  sortable: true,
  sortUndefined: "last",
  meta: { align: "left" },
});

const toolColumns: OTableColumnDef<ToolRow>[] = [
  label("tool", t("llmInsightsTabs.tools.columns.tool")),
  fixed("kind", t("llmInsightsTabs.tools.columns.kind"), COL.status),
  measure("calls", t("llmInsightsTabs.tools.columns.calls")),
  measure("failureRate", t("llmInsightsTabs.tools.columns.failureRate")),
  measure("p50", t("llmInsightsTabs.tools.columns.p50")),
  measure("p95", t("llmInsightsTabs.tools.columns.p95")),
  measure("traces", t("llmInsightsTabs.tools.columns.traces")),
  measure("callsPerTrace", t("llmInsightsTabs.tools.columns.callsPerTrace"), COL.duration),
  fixed("lastFailure", t("llmInsightsTabs.tools.columns.lastFailure"), COL.eventTime),
];
const failureColumns: OTableColumnDef<ToolFailureRow>[] = [
  label("tool", t("llmInsightsTabs.tools.failures.columns.tool")),
  fixed("kind", t("llmInsightsTabs.tools.failures.columns.kind"), COL.status),
  label("label", t("llmInsightsTabs.tools.failures.columns.error")),
  measure("failures", t("llmInsightsTabs.tools.failures.columns.failures")),
  measure("traces", t("llmInsightsTabs.tools.failures.columns.traces")),
  fixed("lastSeen", t("llmInsightsTabs.tools.failures.columns.lastSeen"), COL.eventTime),
];

function onToolRow(row: ToolRow) {
  const cols = ready.value!;
  emit("rows", {
    spanSql: toolRowSpanSql(row, cols),
    spanErrorSql: failureSql(cols),
    title: t("llmInsightsTabs.tools.drill.tool", { tool: row.tool }),
  });
}

function onFailureRow(row: ToolFailureRow) {
  const cols = ready.value!;
  emit("rows", {
    spanSql: toolFailureSpanSql(row, cols),
    spanErrorSql: failureSql(cols),
    title: t("llmInsightsTabs.tools.drill.failure", {
      tool: row.tool,
      error: row.label || t("llmInsightsTabs.common.notReported"),
    }),
  });
}
</script>
