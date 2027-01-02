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

<!-- The MCP server or skill ranking. Tokens are association only (the trace's usage), so the column says so and rows may overlap. -->
<template>
  <LLMPanelCard
    :title="t(`llmInsightsTabs.${kind}.table`)"
    :data-test="`llm-usage-ranking-${kind}`"
  >
    <template #actions>
      <OToggleGroup
        :aria-label="t('llmSkillMcpUsage.sortLabel')"
        :data-test="`llm-usage-ranking-${kind}-sort`"
        :model-value="sort"
        mobile-dropdown
        @update:model-value="(v) => (sort = v as UsageSort)"
      >
        <OToggleGroupItem
          v-for="s in SORTS"
          :key="s"
          :value="s"
          size="sm"
          :data-test="`llm-usage-ranking-sort-${s}`"
        >
          {{ t(`llmSkillMcpUsage.sorts.${s}`) }}
        </OToggleGroupItem>
      </OToggleGroup>
    </template>

    <OTable
      :data="rows"
      :columns="columns"
      row-key="key"
      :loading="loading"
      :show-global-filter="false"
      :fill-height="false"
      pagination="none"
      :tree="kind === 'mcp'"
      :empty-message="
        errorText ??
        t(kind === 'skills' ? 'llmSkillMcpUsage.emptySkill' : 'llmSkillMcpUsage.emptyMcp')
      "
      :data-test="`llm-usage-ranking-${kind}-table`"
      @row-click="onRowClick"
    >
      <template #cell-name="{ row }">
        <span
          :class="nameOf(row) ? 'text-text-body' : 'text-text-secondary italic'"
          class="truncate"
          >{{ nameOf(row) || t("llmSkillMcpUsage.notReported") }}</span
        >
      </template>
      <template #cell-total="{ row }">{{ (row.calls + row.failed).toLocaleString() }}</template>
      <template #cell-failRate="{ row }">
        <span :class="failRate(row) >= 5 ? 'text-status-error-text' : ''">{{
          row.calls + row.failed ? `${failRate(row).toFixed(1)}%` : NO_VALUE
        }}</span>
      </template>
      <template #cell-p50="{ row }">{{ durationText(row.p50) }}</template>
      <template #cell-p95="{ row }">{{ durationText(row.p95) }}</template>
      <template #cell-tools="{ row }">{{
        row.tool === undefined ? row.tools.toLocaleString() : ""
      }}</template>
      <template #cell-sources="{ row }">
        <span :title="row.sourceUris === 1 ? row.sourceUri : undefined">{{
          row.sourceUris ? row.sourceUris.toLocaleString() : NO_VALUE
        }}</span>
      </template>
      <template #cell-tokens="{ row }">{{ tokensText(row) }}</template>
      <template #cell-last="{ row }">
        <OTimeCell
          :value="row.lastSeen"
          mode="absolute"
          :format="LLM_EVENT_TIME_FORMAT"
          :timezone="timezone"
        />
      </template>
    </OTable>
    <div class="text-text-secondary text-2xs flex flex-col gap-0.5 px-3 py-2">
      <span v-if="more" :data-test="`llm-usage-ranking-${kind}-more`">{{
        t("llmSkillMcpUsage.more", { n: USAGE_ROWS })
      }}</span>
      <span v-if="toolsCut" :data-test="`llm-usage-ranking-${kind}-tools-cut`">{{
        t("llmInsightsTabs.mcp.toolsCut", { n: MCP_TOOL_ROWS })
      }}</span>
      <span>{{ t("llmSkillMcpUsage.overlap") }}</span>
    </div>
  </LLMPanelCard>
</template>

<script lang="ts" setup>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OTable from "@/lib/core/Table/OTable.vue";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import LLMPanelCard from "./LLMPanelCard.vue";
import { formatTokens, LLM_EVENT_TIME_FORMAT } from "@/utils/llmUtils";
import { IncompleteSearchError } from "@/utils/searchComplete";
import { useAiOnCancel } from "@/enterprise/composables/useAiCancelView";
import { useLLMStreamQuery } from "./composables/useLLMStreamQuery";
import { splitDuration } from "./llmInsightsDashboard.utils";
import {
  toUsageRows,
  USAGE_ROWS,
  usageFailureSql,
  usageSpanSql,
  usageSql,
  type UsageColumns,
  type UsageRow,
  type UsageSort,
} from "./llmSkillMcpUsage";
import {
  MCP_TOOL_ROWS,
  mcpStatsSql,
  serversWithTools,
  skillStatsSql,
  withStats,
  type ServerRow,
  type UsageKind,
} from "./llmUsageTabs";
import type { TabRowDrill } from "./llmInsightsTabs";

const props = defineProps<{
  kind: UsageKind;
  stream: string;
  /** The page's bare scope predicate (agent + filters). */
  scope: string;
  startTime: number;
  endTime: number;
  /** The stream's usage columns; the parent resolves them before mounting this. */
  cols: UsageColumns;
}>();
const emit = defineEmits<{ (e: "drill", drill: TabRowDrill): void }>();

const SORTS: UsageSort[] = ["calls", "tokens"];
const NO_VALUE = raw("—");

const { t } = useI18nTyped();
const store = useStore();
const timezone = computed(() => store.state.timezone || "UTC");
const { executeQuery, cancelAll } = useLLMStreamQuery({ cancelOnServer: true });

// The tab keeps the sort across a Refresh.
const sort = defineModel<UsageSort>("sort", { default: "calls" });
const rows = ref<ServerRow[]>([]);
const more = ref(false);
const toolsCut = ref(false);
const loading = ref(false);
const errorText = ref<I18nText | null>(null);
let seq = 0;
let landed = false;

const nameOf = (row: ServerRow) => (props.kind === "skills" ? row.skill : (row.tool ?? row.server));
const failRate = (row: ServerRow) => (100 * row.failed) / (row.calls + row.failed || 1);
const durationText = (ms: number | null) => {
  if (ms === null) return NO_VALUE;
  const d = splitDuration(ms * 1000);
  return raw(`${d.value} ${d.unit}`);
};
// No token usage is unknown, not 0; usage on only some of the traces is a lower bound, shown exactly (K rounding could overstate it).
const tokensText = (r: UsageRow) =>
  r.tokenTraces === 0
    ? NO_VALUE
    : r.tokenTraces < r.traces
      ? t("llmSkillMcpUsage.tokensAtLeast", { tokens: r.tokens.toLocaleString() })
      : formatTokens(r.tokens);

const columns = computed<OTableColumnDef[]>(() => {
  const measure = (id: string, header: I18nText, size: number = COL.count) => ({
    id,
    header,
    accessorKey: id,
    size,
    meta: { align: "right" as const },
  });
  const last = {
    id: "last",
    header: t(`llmInsightsTabs.${props.kind}.columns.last`),
    size: COL.eventTime,
    meta: { align: "left" as const },
  };
  const name = {
    id: "name",
    header: t(`llmInsightsTabs.${props.kind}.columns.name`),
    meta: { align: "left" as const, flex: true },
  };
  if (props.kind === "skills") {
    return [
      name,
      measure("calls", t("llmInsightsTabs.skills.columns.loads")),
      measure("failed", t("llmInsightsTabs.skills.columns.failed")),
      measure("reads", t("llmSkillMcpUsage.columns.reads")),
      measure("traces", t("llmSkillMcpUsage.columns.traces")),
      measure("sources", t("llmInsightsTabs.skills.columns.sources")),
      measure("tokens", t("llmSkillMcpUsage.columns.tokensSkill"), COL.type),
      last,
    ];
  }
  return [
    name,
    measure("total", t("llmInsightsTabs.mcp.columns.calls")),
    measure("failRate", t("llmInsightsTabs.mcp.columns.failRate")),
    measure("p50", t("llmInsightsTabs.mcp.columns.p50")),
    measure("p95", t("llmInsightsTabs.mcp.columns.p95")),
    measure("tools", t("llmInsightsTabs.mcp.columns.tools")),
    measure("traces", t("llmSkillMcpUsage.columns.traces")),
    measure("tokens", t("llmSkillMcpUsage.columns.tokensMcp"), COL.type),
    last,
  ];
});

function onRowClick(row: ServerRow) {
  const none = t("llmSkillMcpUsage.notReported");
  const dim = props.kind === "skills" ? "skill" : row.tool !== undefined ? "mcpTool" : "mcpServer";
  emit("drill", {
    spanSql: usageSpanSql(dim, row, props.cols),
    spanErrorSql: usageFailureSql(props.cols),
    title: t(`llmSkillMcpUsage.drill.${dim}`, {
      skill: row.skill,
      server: row.server || none,
      tool: row.tool || none,
    }),
  });
}

type Hits = Array<Record<string, unknown>>;

async function load() {
  // A new selection supersedes the old one: its searches stop and its answers cannot land.
  const mine = ++seq;
  cancelAll();
  const { stream, scope, startTime: start, endTime: end, cols, kind } = props;
  const s = sort.value;
  rows.value = [];
  more.value = false;
  toolsCut.value = false;
  errorText.value = null;
  landed = false;
  loading.value = !!stream;
  if (!stream) return;
  const run = (query: string) =>
    executeQuery(query, start, end, "traces", { rejectIncomplete: true }) as Promise<Hits>;
  try {
    if (kind === "skills") {
      const [hits, stats] = await Promise.all([
        run(usageSql(stream, "skill", s, scope, cols)!),
        run(skillStatsSql(stream, scope, cols)),
      ]);
      if (mine !== seq) return;
      const mapped = toUsageRows(hits, "skill");
      rows.value = withStats(mapped.rows, stats);
      more.value = mapped.more;
    } else {
      const [servers, serverStats, tools, toolStats] = await Promise.all([
        run(usageSql(stream, "mcpServer", s, scope, cols)!),
        run(mcpStatsSql(stream, scope, cols, false)),
        run(usageSql(stream, "mcpTool", s, scope, cols, MCP_TOOL_ROWS + 1)!),
        run(mcpStatsSql(stream, scope, cols, true)),
      ]);
      if (mine !== seq) return;
      const serverRows = toUsageRows(servers, "mcpServer");
      const toolRows = toUsageRows(tools, "mcpTool", MCP_TOOL_ROWS);
      rows.value = serversWithTools(
        withStats(serverRows.rows, serverStats),
        withStats(toolRows.rows, toolStats),
      );
      more.value = serverRows.more;
      toolsCut.value = toolRows.more;
    }
    landed = true;
  } catch (e) {
    if (mine !== seq) return;
    cancelAll();
    errorText.value = t(
      e instanceof IncompleteSearchError
        ? "llmSkillMcpUsage.incomplete"
        : "llmSkillMcpUsage.loadFailed",
    );
    if (!(e instanceof IncompleteSearchError)) console.error("[LLM usage ranking] fetch error", e);
  } finally {
    if (mine === seq) loading.value = false;
  }
}

watch(
  () => [props.stream, props.scope, props.startTime, props.endTime, props.cols, sort.value],
  load,
  { immediate: true },
);
onBeforeUnmount(() => {
  seq++;
  cancelAll();
});
// The page's Cancel keeps the rows already shown.
useAiOnCancel(() => {
  seq++;
  cancelAll();
  if (loading.value && !landed) errorText.value = t("emptyState.searchCancelled.title");
  loading.value = false;
});
</script>
