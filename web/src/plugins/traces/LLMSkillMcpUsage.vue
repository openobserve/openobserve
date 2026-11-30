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

<!-- Tokens are association only (the trace's usage), so the column says so and rows may overlap. -->
<template>
  <LLMPanelCard :title="t('llmSkillMcpUsage.title')" data-test="llm-skill-mcp-usage">
    <template #actions>
      <OToggleGroup
        :aria-label="t('llmSkillMcpUsage.sortLabel')"
        data-test="llm-skill-mcp-usage-sort"
        :model-value="sort"
        mobile-dropdown
        @update:model-value="(v) => (sort = v as UsageSort)"
      >
        <OToggleGroupItem
          v-for="s in SORTS"
          :key="s"
          :value="s"
          size="sm"
          :data-test="`llm-skill-mcp-usage-sort-${s}`"
        >
          {{ t(`llmSkillMcpUsage.sorts.${s}`) }}
        </OToggleGroupItem>
      </OToggleGroup>
      <OToggleGroup
        :aria-label="t('llmSkillMcpUsage.dimensionLabel')"
        data-test="llm-skill-mcp-usage-dim"
        :model-value="dim"
        mobile-dropdown
        @update:model-value="(v) => (dim = v as UsageDim)"
      >
        <OToggleGroupItem
          v-for="d in DIMS"
          :key="d"
          :value="d"
          size="sm"
          :data-test="`llm-skill-mcp-usage-dim-${d}`"
        >
          {{ t(`llmSkillMcpUsage.dims.${d}`) }}
        </OToggleGroupItem>
      </OToggleGroup>
    </template>

    <div
      v-if="schemaReady && !loading && !errorText && !available"
      class="text-compact text-text-secondary p-3"
      data-test="llm-skill-mcp-usage-unset"
    >
      {{ t("llmSkillMcpUsage.unset", { attribute: USAGE_ATTRIBUTES[dim] }) }}
    </div>
    <template v-else>
      <OTable
        :key="dim"
        :data="tableRows"
        :columns="columns"
        row-key="key"
        :loading="loading"
        :show-global-filter="false"
        :fill-height="false"
        pagination="none"
        :empty-message="
          errorText ??
          t(dim === 'skill' ? 'llmSkillMcpUsage.emptySkill' : 'llmSkillMcpUsage.emptyMcp')
        "
        data-test="llm-skill-mcp-usage-table"
        @row-click="onRowClick"
      >
        <template #cell-skill="{ row }">
          <span class="flex min-w-0 flex-col">
            <span class="text-text-body truncate">{{ row.skill }}</span>
            <span v-if="sourceText(row)" class="text-text-secondary text-2xs truncate">{{
              sourceText(row)
            }}</span>
          </span>
        </template>
        <template #cell-server="{ row }">
          <span :class="row.server ? 'text-text-body' : 'text-text-secondary italic'">{{
            row.server || t("llmSkillMcpUsage.notReported")
          }}</span>
        </template>
        <template #cell-tool="{ row }">
          <span :class="row.tool ? 'text-text-body' : 'text-text-secondary italic'">{{
            row.tool || t("llmSkillMcpUsage.notReported")
          }}</span>
        </template>
        <template #cell-tokens="{ row }">{{ row.tokensText }}</template>
      </OTable>
      <div
        v-if="more || coverageText"
        class="text-text-secondary text-2xs flex flex-col gap-0.5 px-3 py-2"
      >
        <span v-if="more" data-test="llm-skill-mcp-usage-more">{{
          t("llmSkillMcpUsage.more", { n: USAGE_ROWS })
        }}</span>
        <template v-if="coverageText">
          <span data-test="llm-skill-mcp-usage-coverage">{{ coverageText }}</span>
          <span v-if="skillOtherText" data-test="llm-skill-mcp-usage-other">{{
            skillOtherText
          }}</span>
          <span data-test="llm-skill-mcp-usage-overlap">{{ t("llmSkillMcpUsage.overlap") }}</span>
        </template>
      </div>
    </template>
  </LLMPanelCard>
</template>

<script lang="ts" setup>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OTable from "@/lib/core/Table/OTable.vue";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import LLMPanelCard from "./LLMPanelCard.vue";
import useStreams from "@/composables/useStreams";
import { formatTokens } from "@/utils/llmUtils";
import { IncompleteSearchError } from "@/utils/searchComplete";
import { useLLMStreamQuery } from "./composables/useLLMStreamQuery";
import {
  toUsageCoverage,
  toUsageRows,
  USAGE_ATTRIBUTES,
  USAGE_ROWS,
  usageColumns,
  usageCoverageSql,
  usageDimAvailable,
  usageFailureSql,
  usageSpanSql,
  usageSql,
  type UsageColumns,
  type UsageCoverage,
  type UsageDim,
  type UsageRow,
  type UsageSort,
} from "./llmSkillMcpUsage";

const props = defineProps<{
  stream: string;
  /** The page's bare scope predicate (agent + filters). */
  scope: string;
  startTime: number;
  endTime: number;
  refreshKey: number;
}>();
const emit = defineEmits<{
  (e: "drill", drill: { spanSql: string; spanErrorSql: string; title: I18nText }): void;
}>();

const DIMS: UsageDim[] = ["skill", "mcpServer", "mcpTool"];
const SORTS: UsageSort[] = ["calls", "tokens"];
const NO_VALUE = raw("—");

const { t } = useI18nTyped();
const { getStream } = useStreams(t);
const { executeQuery, cancelAll } = useLLMStreamQuery({ cancelOnServer: true });

// The dashboard keeps the selection if its data region is cancelled and reopened.
const dim = defineModel<UsageDim>("dim", { default: "skill" });
const sort = defineModel<UsageSort>("sort", { default: "calls" });
const cols = ref(usageColumns([]));
// The stream `cols` belongs to; a different stream's schema is never read as this one's.
const schemaStream = ref("");
const rows = ref<UsageRow[]>([]);
const more = ref(false);
const coverage = ref<UsageCoverage | null>(null);
const loading = ref(false);
const errorText = ref<I18nText | null>(null);
let seq = 0;
let schemaFor: { stream: string; refreshKey: number; columns: Promise<UsageColumns> } | null = null;

const schemaReady = computed(() => schemaStream.value === props.stream);
const available = computed(() => usageDimAvailable(dim.value, cols.value));

type Row = UsageRow & { key: string; tokensText: string };
// No token usage is unknown, not 0; usage on only some of the traces is a lower bound, shown exactly (K rounding could overstate it).
const tokensText = (r: UsageRow) =>
  r.tokenTraces === 0
    ? NO_VALUE
    : r.tokenTraces < r.traces
      ? t("llmSkillMcpUsage.tokensAtLeast", { tokens: r.tokens.toLocaleString() })
      : formatTokens(r.tokens);
const tableRows = computed<Row[]>(() =>
  rows.value.map((r) => ({
    ...r,
    key: `${r.skill ?? ""}|${r.server ?? ""}|${r.tool ?? ""}`,
    tokensText: tokensText(r),
  })),
);

const columns = computed<OTableColumnDef[]>(() => {
  const measure = (id: string, header: I18nText, size: number = COL.count) => ({
    id,
    header,
    accessorKey: id,
    size,
    meta: { align: "right" as const },
  });
  const name: OTableColumnDef[] =
    dim.value === "skill"
      ? [
          {
            id: "skill",
            header: t("llmSkillMcpUsage.columns.skill"),
            meta: { align: "left", flex: true },
          },
        ]
      : [
          {
            id: "server",
            header: t("llmSkillMcpUsage.columns.server"),
            meta: { align: "left", flex: true },
          },
          ...(dim.value === "mcpTool"
            ? [
                {
                  id: "tool",
                  header: t("llmSkillMcpUsage.columns.tool"),
                  meta: { align: "left" as const, flex: true },
                },
              ]
            : []),
        ];
  return [
    ...name,
    measure("calls", t("llmSkillMcpUsage.columns.calls")),
    measure("failed", t("llmSkillMcpUsage.columns.failed")),
    ...(dim.value === "skill" ? [measure("reads", t("llmSkillMcpUsage.columns.reads"))] : []),
    measure("traces", t("llmSkillMcpUsage.columns.traces")),
    measure(
      "tokens",
      t(
        dim.value === "skill"
          ? "llmSkillMcpUsage.columns.tokensSkill"
          : "llmSkillMcpUsage.columns.tokensMcp",
      ),
      COL.type,
    ),
  ];
});

const sourceText = (row: UsageRow) =>
  row.sourceUris > 1
    ? t("llmSkillMcpUsage.sources", { n: row.sourceUris })
    : row.sourceUris === 1
      ? raw(row.sourceUri)
      : "";

const number = (n: number) => n.toLocaleString();
// Hidden over an empty window, where "0 of 0" says nothing.
const coverageText = computed(() => {
  const c = coverage.value;
  if (!c || c.traces === 0 || errorText.value) return "";
  const skill = dim.value === "skill";
  const traces = skill ? c.skillTraces : c.mcpTraces;
  const tokenTraces = skill ? c.skillTokenTraces : c.mcpTokenTraces;
  const spans = t(
    skill ? "llmSkillMcpUsage.coverage.skillSpans" : "llmSkillMcpUsage.coverage.mcpSpans",
    {
      spans: number(skill ? c.skillSpans : c.mcpSpans),
      tools: number(c.toolSpans),
    },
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
  return [spans, reached, tokens].filter(Boolean).join(" · ");
});
const skillOtherText = computed(() =>
  coverageText.value && dim.value === "skill" && (coverage.value?.skillOther ?? 0) > 0
    ? t("llmSkillMcpUsage.skillOther", { n: number(coverage.value!.skillOther) })
    : "",
);

function onRowClick(row: Row) {
  const none = t("llmSkillMcpUsage.notReported");
  emit("drill", {
    spanSql: usageSpanSql(dim.value, row, cols.value),
    spanErrorSql: usageFailureSql(cols.value),
    title: t(`llmSkillMcpUsage.drill.${dim.value}`, {
      skill: row.skill,
      server: row.server || none,
      tool: row.tool || none,
    }),
  });
}

// Reuse the schema across sorts and dimensions; Refresh also sees newly ingested attributes.
function schemaOf(stream: string, refreshKey: number): Promise<UsageColumns> {
  if (schemaFor?.stream !== stream || schemaFor.refreshKey !== refreshKey) {
    const force = refreshKey > 0 && schemaFor?.refreshKey !== refreshKey;
    const columns = (async () =>
      usageColumns((await getStream(stream, "traces", true, force))?.schema ?? []))();
    schemaFor = { stream, refreshKey, columns };
    columns.catch(() => {
      if (schemaFor?.columns === columns) schemaFor = null;
    });
  }
  return schemaFor.columns;
}

async function load() {
  // A new selection supersedes the old one: its searches stop and its answers cannot land.
  const mine = ++seq;
  cancelAll();
  const { stream, scope, startTime: start, endTime: end, refreshKey } = props;
  const d = dim.value;
  const s = sort.value;
  rows.value = [];
  more.value = false;
  errorText.value = null;
  loading.value = !!stream;
  if (!stream) return;
  let columns: UsageColumns;
  try {
    columns = await schemaOf(stream, refreshKey);
  } catch {
    if (mine !== seq) return;
    errorText.value = t("llmSkillMcpUsage.loadFailed");
    loading.value = false;
    return;
  }
  if (mine !== seq) return;
  cols.value = columns;
  schemaStream.value = stream;
  const sql = usageSql(stream, d, s, scope, columns);
  if (!sql) {
    loading.value = false;
    return;
  }
  try {
    const run = (query: string) =>
      executeQuery(query, start, end, "traces", { rejectIncomplete: true }) as Promise<
        Array<Record<string, unknown>>
      >;
    const [hits, totals] = await Promise.all([
      run(sql),
      coverage.value === null ? run(usageCoverageSql(stream, scope, columns)) : null,
    ]);
    if (mine !== seq) return;
    const mapped = toUsageRows(hits, d);
    rows.value = mapped.rows;
    more.value = mapped.more;
    if (totals) coverage.value = toUsageCoverage(totals[0]);
  } catch (e) {
    if (mine !== seq) return;
    cancelAll();
    errorText.value = t(
      e instanceof IncompleteSearchError
        ? "llmSkillMcpUsage.incomplete"
        : "llmSkillMcpUsage.loadFailed",
    );
    if (!(e instanceof IncompleteSearchError)) {
      console.error("[LLM skill and MCP usage] fetch error", e);
    }
  } finally {
    if (mine === seq) loading.value = false;
  }
}

// Coverage includes both dimensions and does not depend on the ranking.
const windowInputs = () => [
  props.stream,
  props.scope,
  props.startTime,
  props.endTime,
  props.refreshKey,
];
watch(windowInputs, () => (coverage.value = null));

watch(() => [...windowInputs(), dim.value, sort.value], load, { immediate: true });
onBeforeUnmount(() => {
  seq++;
  cancelAll();
});
</script>
