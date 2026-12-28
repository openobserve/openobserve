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

<!-- Insights › Prompts: how each prompt version behaves in production. The Prompts page manages the content. -->
<template>
  <div class="flex flex-col gap-2.5 pt-2.5" data-test="llm-insights-tab-prompts">
    <LLMTabState
      v-if="tabState"
      :kind="tabState"
      :attributes="PROMPT_ATTRIBUTES"
      :description="stateDescription"
      @retry="reload"
    />
    <template v-else-if="pc">
      <div class="text-2xs text-text-secondary" data-test="llm-insights-tab-prompts-coverage">
        <OSkeleton v-if="!coverageText" type="text" class="h-3 w-[40%]" />
        <template v-else>{{ coverageText }}</template>
      </div>

      <div class="grid grid-cols-1 gap-2.5 xl:grid-cols-2">
        <LLMTabTable
          class="xl:col-span-2"
          :title="t('llmInsightsTabs.prompts.table.title')"
          :subtitle="t('llmInsightsTabs.prompts.table.subtitle')"
          :sql="tableSql"
          :columns="columns"
          row-key="key"
          :start-time="startTime"
          :end-time="endTime"
          :empty-text="t('llmInsightsTabs.prompts.table.empty')"
          :map-rows="toPromptRows"
          data-test="llm-insights-prompts-table"
          @row-click="onRow"
          @loaded="onLoaded"
        >
          <template #cell-prompt="{ row }">
            <span class="text-text-body truncate">{{ row.prompt }}</span>
          </template>
          <template #cell-version="{ row }">
            <span v-if="row.version" class="truncate font-mono">{{ row.version }}</span>
            <span v-else class="text-text-secondary italic">{{
              t("llmInsightsTabs.common.notReported")
            }}</span>
          </template>
          <template #cell-label="{ row }">
            <span v-if="row.label" class="truncate">{{ row.label }}</span>
            <span v-else class="text-text-muted">{{ NO_VALUE }}</span>
          </template>
          <template #cell-errorRate="{ row }">{{ formatPercent(row.errorRate) }}</template>
          <template #cell-p95="{ row }">{{ formatMicros(row.p95Us ?? undefined) }}</template>
          <template #cell-inputMean="{ row }">{{ meanTokens(row.inputMean) }}</template>
          <template #cell-outputMean="{ row }">{{ meanTokens(row.outputMean) }}</template>
          <template #cell-costPerRequest="{ row }">
            <LLMCostCell
              :cost="row.cost / row.requests"
              :tokens="row.tokens / row.requests"
              :unpriced-tokens="row.unpriced / row.requests"
              scope="row"
              :stream="stream"
              :time-window="{ start: startTime, end: endTime }"
              :status-tracked="!!pc?.costStatus"
            />
          </template>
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
          <template #cell-open="{ row }">
            <router-link
              v-if="links.get(row.key)"
              :to="links.get(row.key)!"
              class="text-text-link hover:text-text-link-hover inline-flex"
              :aria-label="t('llmInsightsTabs.prompts.table.open')"
              :title="t('llmInsightsTabs.prompts.table.open')"
              data-test="llm-insights-prompts-open"
              @click.stop
            >
              <OIcon name="open-in-new" size="xs" />
            </router-link>
          </template>
        </LLMTabTable>

        <template v-if="!pc.version">
          <LLMPanelCard class="xl:col-span-2" :title="t('llmInsightsTabs.prompts.versions.title')">
            <div
              class="text-compact text-text-secondary p-3"
              data-test="llm-insights-prompts-versions-unset"
            >
              {{ t("llmInsightsTabs.prompts.versions.unset") }}
            </div>
          </LLMPanelCard>
        </template>
        <template v-else-if="versionPanels">
          <!-- Keyed by prompt and metric so each restores its own cached result. -->
          <LLMSchemaPanel
            :key="`${metric}::${selectedPrompt}`"
            :panel="versionPanels.metric"
            :stream-name="stream"
            :start-time="startTime"
            :end-time="endTime"
            :agent-filter="scope"
            :dashboard-id="dashboardId"
            :folder-id="folderId"
            @drill="(d) => emit('drill', d)"
          >
            <template #actions>
              <OSelect
                class="w-44"
                size="sm"
                :model-value="selectedPrompt"
                :options="promptOptions"
                :aria-label="t('llmInsightsTabs.prompts.versions.prompt')"
                data-test="llm-insights-prompts-picker"
                @update:model-value="(v) => (selectedPrompt = String(v ?? ''))"
              />
              <OToggleGroup
                :aria-label="t('llmInsightsTabs.prompts.versions.metric')"
                data-test="llm-insights-prompts-metric"
                :model-value="metric"
                mobile-dropdown
                @update:model-value="(v) => (metric = v as PromptMetric)"
              >
                <OToggleGroupItem
                  v-for="m in PROMPT_METRICS"
                  :key="m"
                  :value="m"
                  size="sm"
                  :data-test="`llm-insights-prompts-metric-${m}`"
                >
                  {{ t(`llmInsightsTabs.prompts.versions.metrics.${m}`) }}
                </OToggleGroupItem>
              </OToggleGroup>
            </template>
          </LLMSchemaPanel>
          <LLMSchemaPanel
            :key="`errors::${selectedPrompt}`"
            :panel="versionPanels.errors"
            :stream-name="stream"
            :start-time="startTime"
            :end-time="endTime"
            :agent-filter="scope"
            :dashboard-id="dashboardId"
            :folder-id="folderId"
            @drill="(d) => emit('drill', d)"
          />
        </template>
      </div>
      <div class="text-2xs text-text-secondary flex flex-col gap-0.5">
        <span v-if="versionPanels && metric === 'cost'">{{
          t("llmInsightsTabs.prompts.versions.costNote")
        }}</span>
        <span>{{ t("llmInsightsTabs.prompts.note") }}</span>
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
import { useRouter, type RouteLocationRaw } from "vue-router";
import { useStore } from "vuex";
import { useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { formatTokens, LLM_EVENT_TIME_FORMAT } from "@/utils/llmUtils";
import { llmPromptsQuery } from "@/services/llm-prompts.service.queries";
import { aiPromptsRoute } from "@/views/AIObservability/promptRoutes";
import LLMTabTable from "./LLMTabTable.vue";
import LLMTabState from "./LLMTabState.vue";
import LLMSchemaPanel from "./LLMSchemaPanel.vue";
import LLMPanelCard from "./LLMPanelCard.vue";
import LLMCostCell from "./LLMCostCell.vue";
import { useStreamColumns } from "./composables/useStreamColumns";
import { useTabCoverage } from "./composables/useTabCoverage";
import type { LLMPanelDrill } from "./llmInsightsDrill";
import type { TabRowDrill } from "./llmInsightsTabs";
import { formatMicros, formatPercent, NO_VALUE } from "./config/llmInsightsModelsPanels";
import {
  PROMPT_METRICS,
  promptVersionPanels,
  type PromptMetric,
} from "./config/llmInsightsPromptsPanels";
import {
  managedPrompt,
  PROMPT_ATTRIBUTES,
  PROMPT_ERROR_SQL,
  promptColumns,
  promptCoverageSql,
  promptNames,
  promptSpanSql,
  promptTableSql,
  promptVersionNumber,
  toPromptCoverage,
  toPromptRows,
  type PromptRow,
} from "./llmInsightsPromptsTab";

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
const router = useRouter();
const timezone = computed(() => store.state.timezone || "UTC");
const org = computed(() => String(store.state.selectedOrganization?.identifier ?? ""));

const {
  columns: streamCols,
  failed: schemaFailed,
  reload,
} = useStreamColumns(
  () => props.stream,
  () => props.refreshKey,
);
/** Null while loading or when a required column is missing, so no query names an absent column. */
const pc = computed(() => (streamCols.value ? promptColumns(streamCols.value) : null));

const {
  coverage,
  error: coverageError,
  cancelled: coverageCancelled,
} = useTabCoverage({
  sql: () => pc.value && promptCoverageSql(props.stream, props.scope, pc.value),
  startTime: () => props.startTime,
  endTime: () => props.endTime,
  version: () => streamCols.value,
  map: (hit) => toPromptCoverage(hit, pc.value!),
  label: "LLM Insights prompts",
});

const tabState = computed<"unset" | "empty" | "failed" | null>(() => {
  if (schemaFailed.value || coverageError.value) return "failed";
  if (streamCols.value && !pc.value) return "unset";
  return coverage.value?.promptCalls === 0 ? "empty" : null;
});
const stateDescription = computed(() =>
  coverageError.value === "incomplete" ? t("llmInsightsTabs.common.incomplete") : undefined,
);

const coverageText = computed(() => {
  if (coverageCancelled.value) return t("emptyState.searchCancelled.title");
  const c = coverage.value;
  if (!c) return "";
  return [
    t("llmInsightsTabs.prompts.coverage", {
      share: formatPercent(c.calls > 0 ? (100 * c.promptCalls) / c.calls : 0),
    }),
    t("llmInsightsTabs.prompts.coveragePrompts", { n: c.prompts.toLocaleString() }),
    c.versions === null
      ? ""
      : t("llmInsightsTabs.prompts.coverageVersions", { n: c.versions.toLocaleString() }),
  ]
    .filter(Boolean)
    .join(" · ");
});

const tableSql = computed(() => pc.value && promptTableSql(props.stream, props.scope, pc.value));
const rows = ref<PromptRow[]>([]);

// The prompt the version charts show: the most requested one until the user picks another.
const selectedPrompt = ref("");
const metric = ref<PromptMetric>("requests");
const promptOptions = computed(() => promptNames(rows.value));
function onLoaded(loaded: PromptRow[]) {
  rows.value = loaded;
  const names = promptNames(loaded);
  if (!names.includes(selectedPrompt.value)) selectedPrompt.value = names[0] ?? "";
}
const versionPanels = computed(
  () =>
    pc.value &&
    selectedPrompt.value &&
    promptVersionPanels(selectedPrompt.value, metric.value, pc.value),
);

// Prompts is enterprise only; its list is read once per org to tell which rows it manages.
const promptsRouted = router.hasRoute("aiPrompts");
const managedQuery = useQuery(() => ({
  ...llmPromptsQuery(org.value),
  enabled: promptsRouted && !!org.value && !!pc.value,
}));
const links = computed(() => {
  const prompts = managedQuery.data.value ?? [];
  return new Map<string, RouteLocationRaw>(
    rows.value.flatMap((row) => {
      const managed = managedPrompt(prompts, row.prompt);
      if (!managed) return [];
      const version = promptVersionNumber(row.version);
      return [
        [
          row.key,
          aiPromptsRoute(org.value, {
            entityId: managed.entityId,
            ...(version !== null && version <= managed.latestVersion ? { version } : {}),
          }),
        ],
      ];
    }),
  );
});

/** Means keep whole tokens; none reported is "—", not 0. */
const meanTokens = (v: number | null) => (v === null ? NO_VALUE : formatTokens(Math.round(v)));

const measure = (
  id: string,
  header: I18nText,
  accessorFn: (row: PromptRow) => number | undefined,
  size: number = COL.count,
): OTableColumnDef<PromptRow> => ({
  id,
  header,
  accessorFn,
  size,
  sortable: true,
  sortUndefined: "last",
  meta: { align: "right" },
});
const time = (id: "firstSeen" | "lastSeen", header: I18nText): OTableColumnDef<PromptRow> => ({
  id,
  header,
  accessorKey: id,
  size: COL.eventTime,
  sortable: true,
  meta: { align: "left" },
});

const columns = computed<OTableColumnDef<PromptRow>[]>(() => [
  {
    id: "prompt",
    header: t("llmInsightsTabs.prompts.table.columns.prompt"),
    accessorKey: "prompt",
    sortable: true,
    meta: { align: "left", flex: true },
  },
  ...(pc.value?.version
    ? [
        {
          id: "version",
          header: t("llmInsightsTabs.prompts.table.columns.version"),
          accessorKey: "version",
          size: COL.version,
          sortable: true,
          meta: { align: "left" },
        } satisfies OTableColumnDef<PromptRow>,
      ]
    : []),
  ...(pc.value?.label
    ? [
        {
          id: "label",
          header: t("llmInsightsTabs.prompts.table.columns.label"),
          accessorKey: "label",
          size: COL.version,
          sortable: true,
          meta: { align: "left" },
        } satisfies OTableColumnDef<PromptRow>,
      ]
    : []),
  measure("requests", t("llmInsightsTabs.prompts.table.columns.requests"), (r) => r.requests),
  measure("errorRate", t("llmInsightsTabs.prompts.table.columns.errorRate"), (r) => r.errorRate),
  measure(
    "p95",
    t("llmInsightsTabs.prompts.table.columns.p95"),
    (r) => r.p95Us ?? undefined,
    COL.duration,
  ),
  measure(
    "inputMean",
    t("llmInsightsTabs.prompts.table.columns.inputMean"),
    (r) => r.inputMean ?? undefined,
    COL.price,
  ),
  measure(
    "outputMean",
    t("llmInsightsTabs.prompts.table.columns.outputMean"),
    (r) => r.outputMean ?? undefined,
    COL.price,
  ),
  measure(
    "costPerRequest",
    t("llmInsightsTabs.prompts.table.columns.costPerRequest"),
    (r) => (r.cost > 0 ? r.cost / r.requests : undefined),
    COL.price,
  ),
  time("firstSeen", t("llmInsightsTabs.prompts.table.columns.firstSeen")),
  time("lastSeen", t("llmInsightsTabs.prompts.table.columns.lastSeen")),
  ...(promptsRouted
    ? [
        {
          id: "open",
          header: raw(""),
          size: COL.interval,
          isAction: true,
          meta: { align: "center" },
        } satisfies OTableColumnDef<PromptRow>,
      ]
    : []),
]);

function onRow(row: PromptRow) {
  emit("rows", {
    spanSql: promptSpanSql(row, pc.value!),
    spanErrorSql: PROMPT_ERROR_SQL,
    title: row.version
      ? t("llmInsightsTabs.prompts.drill", { prompt: row.prompt, version: row.version })
      : t("llmInsightsTabs.prompts.drillUnversioned", { prompt: row.prompt }),
  });
}
</script>
