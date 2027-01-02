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

<!-- The MCP and Skills tabs: one layout, read from the attributes the stream reports (never from tool names). -->
<template>
  <div class="flex flex-col gap-2.5 pt-2.5" :data-test="`llm-insights-tab-${kind}`">
    <LLMTabState v-if="failed" kind="failed" @retry="retry" />
    <LLMTabState v-else-if="cols && !available" kind="unset" :attributes="attribute" />
    <template v-else-if="cols && coverage">
      <LLMTabState v-if="kindSpans === 0" kind="empty" />
      <template v-else>
        <div
          class="text-text-secondary text-2xs flex flex-col gap-0.5"
          data-test="llm-usage-coverage"
        >
          <span>{{ coverageText }}</span>
          <span v-if="skillOtherText" data-test="llm-usage-skill-other">{{ skillOtherText }}</span>
        </div>
        <LLMUsageRanking
          v-model:sort="sort"
          :kind="kind"
          :stream="stream"
          :scope="scope"
          :start-time="startTime"
          :end-time="endTime"
          :cols="cols"
          @drill="(d) => emit('rows', d)"
        />
        <div class="grid grid-cols-1 gap-2.5 xl:grid-cols-2">
          <LLMSchemaPanel
            v-for="panel in panels"
            :key="`${panel.id}::${dashboardId}`"
            :panel="panel"
            :stream-name="stream"
            :start-time="startTime"
            :end-time="endTime"
            :agent-filter="scope"
            :dashboard-id="dashboardId"
            :folder-id="folderId"
            @drill="(d) => emit('drill', d)"
          />
          <LLMTabTable
            v-if="kind === 'skills'"
            :title="t('llmInsightsTabs.skills.resources')"
            :sql="resourcesSql"
            :columns="resourceColumns"
            row-key="key"
            :start-time="startTime"
            :end-time="endTime"
            :map-rows="toResourceRows"
            :empty-text="t('llmInsightsTabs.skills.resourcesEmpty')"
            :unset-text="t('llmInsightsTabs.skills.resourcesUnset')"
            data-test="llm-skills-resources"
            @row-click="onResourceClick"
          >
            <template #cell-resource="{ row }">
              <span class="truncate font-mono text-xs">{{ row.resource }}</span>
            </template>
          </LLMTabTable>
          <LLMTabTable
            v-if="kind === 'skills' && !agentMode"
            :title="t('llmInsightsTabs.skills.byAgent')"
            :sql="byAgentSql"
            :columns="agentColumns"
            row-key="key"
            :start-time="startTime"
            :end-time="endTime"
            :map-rows="toAgentRows"
            :empty-text="t('llmSkillMcpUsage.emptySkill')"
            :unset-text="t('llmInsightsTabs.skills.byAgentUnset')"
            data-test="llm-skills-by-agent"
            @row-click="onAgentClick"
          />
          <LLMTabTable
            :title="t(`llmInsightsTabs.${kind}.failures`)"
            :sql="failuresSql"
            :columns="failureColumns"
            row-key="key"
            :start-time="startTime"
            :end-time="endTime"
            :map-rows="(hits) => toFailureRows(hits, kind)"
            :empty-text="t(`llmInsightsTabs.${kind}.failuresEmpty`)"
            :class="kind === 'mcp' ? 'xl:col-span-2' : ''"
            data-test="llm-usage-failures"
            @row-click="onFailureClick"
          >
            <template #cell-name="{ row }">
              <span
                :class="(row.server ?? row.skill) ? 'text-text-body' : 'text-text-secondary italic'"
                >{{ (row.server ?? row.skill) || t("llmSkillMcpUsage.notReported") }}</span
              >
            </template>
            <template #cell-errorType="{ row }">
              <span :class="row.errorType ? 'font-mono text-xs' : 'text-text-secondary italic'">{{
                row.errorType || t("llmSkillMcpUsage.notReported")
              }}</span>
            </template>
            <template #cell-last="{ row }">
              <OTimeCell
                :value="row.lastSeen"
                mode="absolute"
                :format="LLM_EVENT_TIME_FORMAT"
                :timezone="timezone"
              />
            </template>
          </LLMTabTable>
        </div>
      </template>
    </template>
    <div v-else class="flex flex-col gap-2.5" data-test="llm-usage-loading">
      <OSkeleton type="text" class="h-3 w-1/2" />
      <OSkeleton type="rect" class="h-48 w-full" />
    </div>
  </div>
</template>

<script lang="ts" setup>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { LLM_EVENT_TIME_FORMAT } from "@/utils/llmUtils";
import LLMSchemaPanel from "./LLMSchemaPanel.vue";
import LLMTabState from "./LLMTabState.vue";
import LLMTabTable from "./LLMTabTable.vue";
import LLMUsageRanking from "./LLMUsageRanking.vue";
import { useStreamColumns } from "./composables/useStreamColumns";
import { useLLMStreamQuery } from "./composables/useLLMStreamQuery";
import type { LLMPanelDrill } from "./llmInsightsDrill";
import type { TabRowDrill } from "./llmInsightsTabs";
import {
  toUsageCoverage,
  USAGE_ATTRIBUTES,
  usageColumns,
  usageCoverageSql,
  usageDimAvailable,
  type UsageCoverage,
  type UsageSort,
} from "./llmSkillMcpUsage";
import {
  mcpPanels,
  skillAgentSpanSql,
  skillPanels,
  skillResourceSpanSql,
  skillResourcesSql,
  skillsByAgentSql,
  toFailureRows,
  usageFailureSpanSql,
  usageFailuresSql,
  type FailureRow,
  type UsageKind,
} from "./llmUsageTabs";

const props = defineProps<{
  kind: UsageKind;
  stream: string;
  scope: string;
  startTime: number;
  endTime: number;
  refreshKey: number;
  dashboardId: string;
  folderId: string;
  /** One agent in scope: "skills by agent" would list only it. */
  agentMode?: boolean;
}>();
const emit = defineEmits<{
  (e: "drill", d: LLMPanelDrill): void;
  (e: "rows", d: TabRowDrill): void;
}>();

const { t } = useI18nTyped();
const store = useStore();
const timezone = computed(() => store.state.timezone || "UTC");
const { executeQuery, cancelAll } = useLLMStreamQuery({ cancelOnServer: true });

const {
  columns,
  failed: schemaFailed,
  reload,
} = useStreamColumns(
  () => props.stream,
  () => props.refreshKey,
);
const cols = computed(() =>
  columns.value ? usageColumns([...columns.value].map((name) => ({ name }))) : null,
);
const available = computed(
  () => !!cols.value && usageDimAvailable(props.kind === "mcp" ? "mcpServer" : "skill", cols.value),
);
const attribute = computed(() => USAGE_ATTRIBUTES[props.kind === "mcp" ? "mcpServer" : "skill"]);
const sort = ref<UsageSort>("calls");

const coverage = ref<UsageCoverage | null>(null);
const coverageFailed = ref(false);
const failed = computed(() => schemaFailed.value || coverageFailed.value);
let seq = 0;

async function loadCoverage() {
  const mine = ++seq;
  cancelAll();
  coverage.value = null;
  coverageFailed.value = false;
  const c = cols.value;
  if (!c || !available.value) return;
  try {
    const hits = (await executeQuery(
      usageCoverageSql(props.stream, props.scope, c),
      props.startTime,
      props.endTime,
      "traces",
      { rejectIncomplete: true },
    )) as Array<Record<string, unknown>>;
    if (mine !== seq) return;
    coverage.value = toUsageCoverage(hits[0]) ?? toUsageCoverage({});
  } catch (e) {
    if (mine !== seq) return;
    coverageFailed.value = true;
    console.error("[LLM usage tab] coverage error", e);
  }
}
watch(() => [cols.value, props.scope, props.startTime, props.endTime], loadCoverage, {
  immediate: true,
});
onBeforeUnmount(() => {
  seq++;
  cancelAll();
});

function retry() {
  if (schemaFailed.value) reload();
  else loadCoverage();
}

const kindSpans = computed(() =>
  props.kind === "mcp" ? coverage.value?.mcpSpans : coverage.value?.skillSpans,
);

const number = (n: number) => n.toLocaleString();
const coverageText = computed(() => {
  const c = coverage.value;
  if (!c) return "";
  const skill = props.kind === "skills";
  const traces = skill ? c.skillTraces : c.mcpTraces;
  const tokenTraces = skill ? c.skillTokenTraces : c.mcpTokenTraces;
  const spans = t(
    skill ? "llmSkillMcpUsage.coverage.skillSpans" : "llmSkillMcpUsage.coverage.mcpSpans",
    { spans: number(skill ? c.skillSpans : c.mcpSpans), tools: number(c.toolSpans) },
  );
  const reached = t(
    skill ? "llmSkillMcpUsage.coverage.skillTraces" : "llmSkillMcpUsage.coverage.mcpTraces",
    { traces: number(traces), total: number(c.traces) },
  );
  const tokens =
    c.tokenTraces === 0
      ? t("llmSkillMcpUsage.coverage.noTokensWindow")
      : traces === 0
        ? ""
        : tokenTraces === 0
          ? t("llmSkillMcpUsage.coverage.noTokensRows")
          : t("llmSkillMcpUsage.coverage.tokens", {
              tokens: number(skill ? c.skillTokens : c.mcpTokens),
              all: number(c.tokens),
            });
  return raw([spans, reached, tokens].filter(Boolean).join(" · "));
});
const skillOtherText = computed(() =>
  props.kind === "skills" && (coverage.value?.skillOther ?? 0) > 0
    ? t("llmSkillMcpUsage.skillOther", { n: number(coverage.value!.skillOther) })
    : "",
);

const panels = computed(() =>
  !cols.value
    ? []
    : props.kind === "mcp"
      ? mcpPanels(cols.value, t("llmSkillMcpUsage.notReported"))
      : skillPanels(cols.value),
);

const measure = (id: string, header: ReturnType<typeof t>) => ({
  id,
  header,
  accessorKey: id,
  size: COL.count,
  sortable: true,
  meta: { align: "right" as const },
});

const failuresSql = computed(() =>
  cols.value ? usageFailuresSql(props.stream, props.kind, props.scope, cols.value) : null,
);
const failureColumns = computed<OTableColumnDef<FailureRow>[]>(() => [
  {
    id: "name",
    header:
      props.kind === "mcp"
        ? t("llmSkillMcpUsage.columns.server")
        : t("llmInsightsTabs.skills.columns.name"),
    accessorFn: (r) => r.server ?? r.skill ?? "",
    sortable: true,
    meta: { align: "left", flex: true },
  },
  {
    id: "errorType",
    header: t("llmInsightsTabs.mcp.columns.errorType"),
    accessorKey: "errorType",
    sortable: true,
    meta: { align: "left", flex: true },
  },
  measure("failed", t("llmInsightsTabs.mcp.columns.failed")),
  measure("traces", t("llmSkillMcpUsage.columns.traces")),
  {
    id: "last",
    header: t("llmInsightsTabs.mcp.columns.lastFailed"),
    accessorKey: "lastSeen",
    size: COL.eventTime,
    sortable: true,
    meta: { align: "left" },
  },
]);
function onFailureClick(row: FailureRow) {
  const none = t("llmSkillMcpUsage.notReported");
  emit("rows", {
    spanSql: usageFailureSpanSql(props.kind, row, cols.value!),
    title: t(`llmInsightsTabs.${props.kind}.failureDrill`, {
      name: (row.server ?? row.skill) || none,
      error: row.errorType || none,
    }),
  });
}

interface ResourceRow {
  key: string;
  skill: string;
  resource: string;
  reads: number;
  failed: number;
  traces: number;
}
const resourcesSql = computed(() =>
  cols.value ? skillResourcesSql(props.stream, props.scope, cols.value) : null,
);
const toResourceRows = (hits: Array<Record<string, unknown>>): ResourceRow[] =>
  hits.map((h) => ({
    key: `${h.skill}|${h.resource}`,
    skill: String(h.skill ?? ""),
    resource: String(h.resource ?? ""),
    reads: Number(h.reads) || 0,
    failed: Number(h.failed) || 0,
    traces: Number(h.traces) || 0,
  }));
const resourceColumns = computed<OTableColumnDef<ResourceRow>[]>(() => [
  {
    id: "skill",
    header: t("llmInsightsTabs.skills.columns.name"),
    accessorKey: "skill",
    sortable: true,
    meta: { align: "left" },
  },
  {
    id: "resource",
    header: t("llmInsightsTabs.skills.columns.resource"),
    accessorKey: "resource",
    sortable: true,
    meta: { align: "left", flex: true },
  },
  measure("reads", t("llmSkillMcpUsage.columns.reads")),
  measure("failed", t("llmInsightsTabs.mcp.columns.failed")),
]);
function onResourceClick(row: ResourceRow) {
  emit("rows", {
    spanSql: skillResourceSpanSql(row, cols.value!),
    title: t("llmInsightsTabs.skills.resourceDrill", { skill: row.skill, resource: row.resource }),
  });
}

interface AgentRow {
  key: string;
  agent: string;
  skill: string;
  loads: number;
  traces: number;
}
const byAgentSql = computed(() =>
  cols.value
    ? skillsByAgentSql(
        props.stream,
        props.scope,
        cols.value,
        columns.value?.has("gen_ai_agent_name") ?? false,
      )
    : null,
);
const toAgentRows = (hits: Array<Record<string, unknown>>): AgentRow[] =>
  hits.map((h) => ({
    key: `${h.agent}|${h.skill}`,
    agent: String(h.agent ?? ""),
    skill: String(h.skill ?? ""),
    loads: Number(h.loads) || 0,
    traces: Number(h.traces) || 0,
  }));
const agentColumns = computed<OTableColumnDef<AgentRow>[]>(() => [
  {
    id: "agent",
    header: t("llmInsightsTabs.skills.columns.agent"),
    accessorKey: "agent",
    sortable: true,
    meta: { align: "left", flex: true },
  },
  {
    id: "skill",
    header: t("llmInsightsTabs.skills.columns.name"),
    accessorKey: "skill",
    sortable: true,
    meta: { align: "left", flex: true },
  },
  measure("loads", t("llmInsightsTabs.skills.columns.loads")),
  measure("traces", t("llmSkillMcpUsage.columns.traces")),
]);
function onAgentClick(row: AgentRow) {
  emit("rows", {
    spanSql: skillAgentSpanSql(row, cols.value!),
    title: t("llmInsightsTabs.skills.agentDrill", { skill: row.skill, agent: row.agent }),
  });
}
</script>
