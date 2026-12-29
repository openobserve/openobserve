<template>
  <ODrawer
    bleed
    :open="open"
    side="right"
    :width="70"
    :title="raw(row?.name)"
    :title-data-test="'scorer-detail-name-badge'"
    :sub-title="t('onlineEvals.scorer.detail.eyebrow')"
    data-test="scorer-detail"
    @update:open="handleOpenChange"
  >
    <template #header-right>
      <DateTimePickerDashboard
        ref="dateTimePickerRef"
        v-model="selectedDate"
        :auto-apply-dashboard="true"
        calendar-presets
        class="flex-none"
        data-test="scorer-detail-runs-window"
      />
      <AiRefreshControls
        data-test="scorer-detail"
        in-drawer
        :is-loading="isLoadingKpis || isLoadingRuns"
        :last-run-at="runsLastRunAt"
        size="header"
        @refresh="refreshRuns"
        @cancel="cancelRunsData"
      />
    </template>
    <div class="flex h-full min-h-0 flex-col">
      <OStatStrip
        :items="kpiStats"
        :loading="isLoadingKpis"
        :reset-key="scorerIdRef"
        label-top
        class="px-page-edge shrink-0 py-3"
        data-test="scorer-detail-kpis"
      />

      <!-- ── Tab strip ── -->
      <OTabs
        :model-value="activeTab"
        bordered
        class="px-page-edge shrink-0"
        data-test="scorer-detail-tabs"
        @update:model-value="activeTab = $event as TabId"
      >
        <OTab
          v-for="tab in tabs"
          :key="tab.id"
          :name="tab.id"
          :data-test="`scorer-detail-tab-${tab.id}`"
        >
          <span>{{ tab.label }}</span>
          <OTag
            v-if="tab.count != null"
            type="countChip"
            :value="activeTab === tab.id ? 'primary' : 'neutral'"
            >{{ tab.count }}</OTag
          >
        </OTab>
      </OTabs>

      <!-- ── Body ── -->
      <div
        class="flex min-h-0 flex-1 flex-col gap-3 overflow-auto"
        :class="{ 'pb-4.5': activeTab !== 'runs', 'pt-2': activeTab !== 'versions' }"
      >
        <!-- v-show keeps the agent filter mounted across tab switches. -->
        <div
          v-show="runsEnabled"
          class="px-page-edge flex flex-wrap items-center justify-end gap-2"
        >
          <div class="w-56 shrink-0">
            <OSelect
              v-model="agentKey"
              :options="agentOptions"
              labelKey="label"
              valueKey="value"
              class="rounded-default w-full"
              data-test="scorer-detail-runs-agent-filter"
            />
          </div>
        </div>

        <template v-if="activeTab === 'configuration'">
          <section class="px-page-edge flex flex-col gap-2">
            <ODescriptionList dense label-width="narrow">
              <ODescriptionItem :label="t('onlineEvals.scorer.detail.scorerTypeLabel')">
                <span class="inline-flex flex-wrap items-center gap-1.5">
                  <OTag type="scorerType" :value="scorerType" />
                  <OTag type="fieldTag" value="soft"
                    >{{ t("onlineEvals.versionPrefix") }}{{ row.version }}</OTag
                  >
                </span>
              </ODescriptionItem>
              <template v-if="scorerType === 'llm_judge'">
                <ODescriptionItem :label="t('onlineEvals.scorer.detail.providerLabel')">
                  <template v-if="provider">{{ provider.name }}</template>
                  <span v-else class="text-text-secondary italic">{{
                    t("onlineEvals.scorer.detail.providerUnknown")
                  }}</span>
                </ODescriptionItem>
                <ODescriptionItem :label="t('onlineEvals.scorer.detail.modelLabel')">
                  <template v-if="judgeModel">{{ judgeModel }}</template>
                </ODescriptionItem>
              </template>
              <ODescriptionItem
                v-if="scorerType === 'remote'"
                :label="t('onlineEvals.scorer.detail.endpointLabel')"
              >
                <template v-if="remoteEndpoint">{{ remoteEndpoint }}</template>
              </ODescriptionItem>
              <ODescriptionItem :label="t('onlineEvals.scorer.detail.producesSection')">
                <span
                  v-if="producesConfig"
                  class="inline-flex flex-wrap items-center gap-1.5"
                  data-test="scorer-detail-produces"
                >
                  <span class="text-text-heading font-semibold">{{ producesConfig.name }}</span>
                  <OTag type="fieldTag" value="soft"
                    >{{ t("onlineEvals.versionPrefix") }}{{ producesConfig.version }}</OTag
                  >
                  <OTag type="evalDataType" :value="dataTypeOf(producesConfig)" />
                </span>
                <span v-else class="text-text-secondary" data-test="scorer-detail-produces-empty">{{
                  t("onlineEvals.scorer.detail.producesEmpty")
                }}</span>
              </ODescriptionItem>
            </ODescriptionList>
          </section>

          <section v-if="row.template" class="px-page-edge">
            <OCodeBlock
              :code="row.template"
              lang="text"
              chrome="editor"
              :filename="templateTitle"
              :highlight="false"
              wrap
              padded
              :max-lines="10"
              class="my-0!"
              data-test="scorer-detail-template"
            >
              <template v-if="variables.length" #actions>
                <OTag type="fieldTag" value="soft">
                  {{ variables.length }}
                  {{ t("onlineEvals.scorer.detail.variablesSuffix", variables.length) }}
                </OTag>
              </template>
            </OCodeBlock>
          </section>

          <section v-if="outputSchemaPretty" class="px-page-edge">
            <OCodeBlock
              :code="outputSchemaPretty"
              lang="json"
              chrome="editor"
              :filename="t('onlineEvals.scorer.detail.outputSchemaSection')"
              padded
              :max-lines="10"
              class="my-0!"
              data-test="scorer-detail-output-schema"
            />
          </section>

          <section class="px-page-edge flex flex-col gap-2">
            <OText variant="card-title">
              {{ t("onlineEvals.scorer.detail.metadataSection") }}
            </OText>
            <ODescriptionList dense label-width="narrow">
              <ODescriptionItem :label="t('onlineEvals.scorer.detail.createdLabel')">
                <template v-if="createdAt">{{ formatTimestamp(createdAt) }}</template>
              </ODescriptionItem>
              <ODescriptionItem :label="t('onlineEvals.scorer.detail.updatedLabel')">
                <template v-if="updatedAt">{{ formatTimestamp(updatedAt) }}</template>
              </ODescriptionItem>
            </ODescriptionList>
          </section>
        </template>

        <!-- Versions -->
        <template v-else-if="activeTab === 'versions'">
          <div class="px-page-edge">
            <ScorerVersionsTab
              :versions="versions"
              :loading="versionsLoading"
              :loading-reset-key="scorerIdRef"
              :active-version="row.version"
            />
          </div>
        </template>

        <!-- Runs -->
        <template v-else-if="activeTab === 'runs'">
          <OTable
            data-test="scorer-detail-runs-table"
            :enable-column-resize="true"
            :persist-columns="true"
            table-id="scorer-runs"
            :data="runs"
            :columns="runColumns"
            row-key="id"
            :loading="isLoadingRuns"
            :loading-reset-key="scorerIdRef"
            :show-global-filter="false"
            :show-footer="false"
            :page-size="20"
            :page-size-options="[20, 50, 100, 250, 500]"
            :empty-message="t('onlineEvals.scorer.detail.runs.empty')"
            show-index
            width="100%"
            class="w-full"
          >
            <template #cell-timestampMs="{ row }">
              <span class="text-text-secondary">{{ relativeTime(row.timestampMs) }}</span>
            </template>
            <template #cell-jobId="{ row }">
              <span>{{ jobNameFor(row.jobId) }}</span>
            </template>
            <template #cell-targetSpanId="{ row }">
              <span v-if="row.targetSpanId">{{ row.targetSpanId }}</span>
              <span v-else class="text-text-secondary">—</span>
            </template>
            <template #cell-targetTraceId="{ row }">
              <span v-if="row.targetTraceId">{{ row.targetTraceId }}</span>
              <span v-else class="text-text-secondary">—</span>
            </template>
            <template #cell-scoreDisplay="{ row }">
              <span>{{ row.scoreDisplay }}</span>
            </template>
            <template #cell-latencyMs="{ row }">
              <span>{{ row.latencyMs != null ? formatLatency(row.latencyMs) : "—" }}</span>
            </template>
            <template #cell-status="{ row }">
              <OTag type="evalRunStatus" :value="row.status" />
            </template>
          </OTable>
        </template>

        <!-- Used by -->
        <template v-else-if="activeTab === 'usedBy'">
          <div class="px-page-edge flex flex-col gap-4.5">
            <OEmptyState
              v-if="usedByCount === 0 && !experimentsLoading"
              size="inline"
              :title="t('onlineEvals.scorer.detail.usedByEmpty')"
              data-test="scorer-detail-used-by-empty"
            />
            <ul v-else class="m-0 flex list-none flex-col gap-2 p-0">
              <li v-for="job in usedByJobs" :key="job.id">
                <OButton
                  variant="ghost"
                  class="group bg-card-bg! rounded-default! border-text-secondary/16! hover:border-accent/35! h-auto! w-full justify-start! gap-2! border! px-3! py-2!"
                  :data-test="`scorer-detail-used-by-item-${job.name}`"
                  @click="emit('view-job', job)"
                >
                  <OIcon name="play-arrow" size="xs" class="text-text-secondary shrink-0" />
                  <span
                    class="text-text-heading min-w-0 flex-1 truncate text-start font-semibold"
                    >{{ job.name }}</span
                  >
                  <OTag
                    type="evalStatus"
                    :value="statusOf(job)"
                    :label="t(`onlineEvals.jobStatus.${statusOf(job)}`)"
                  />
                  <OIcon
                    name="chevron-right"
                    size="sm"
                    class="text-text-secondary group-hover:text-accent shrink-0 opacity-50 group-hover:opacity-100"
                  />
                </OButton>
              </li>
              <li v-for="experiment in usedByExperiments" :key="experiment.id">
                <OButton
                  variant="ghost"
                  class="group bg-card-bg! rounded-default! border-text-secondary/16! hover:border-accent/35! h-auto! w-full justify-start! gap-2! border! px-3! py-2!"
                  :data-test="`scorer-detail-used-by-experiment-${experiment.name}`"
                  @click="router.push(aiExperimentDetailRoute(orgId, experiment.id))"
                >
                  <OIcon name="science" size="xs" class="text-text-secondary shrink-0" />
                  <span
                    class="text-text-heading min-w-0 flex-1 truncate text-start font-semibold"
                    >{{ experiment.name }}</span
                  >
                  <OTag type="fieldTag" value="soft">{{
                    t("onlineEvals.scorer.detail.usedByExperiment")
                  }}</OTag>
                  <OIcon
                    name="chevron-right"
                    size="sm"
                    class="text-text-secondary group-hover:text-accent shrink-0 opacity-50 group-hover:opacity-100"
                  />
                </OButton>
              </li>
            </ul>
          </div>
        </template>
      </div>
    </div>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import { timestampToTimezoneDate } from "@/utils/timezone";
import { useRouter } from "vue-router";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import ODescriptionList from "@/lib/lists/DescriptionList/ODescriptionList.vue";
import ODescriptionItem from "@/lib/lists/DescriptionList/ODescriptionItem.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import DateTimePickerDashboard from "@/components/DateTimePickerDashboard.vue";
import AiRefreshControls from "@/enterprise/components/AIObservability/AiRefreshControls.vue";
import ScorerVersionsTab from "./ScorerVersionsTab.vue";
import { genAiAgentsQuery } from "@/services/gen-ai-agent-mapping.queries";
import { queryClient } from "@/composables/query/queryClient";
import { experimentsBareListQuery } from "@/services/llm-experiments.queries";
import type { LlmExperiment } from "@/services/llm-experiments.service";
import { aiExperimentDetailRoute } from "@/enterprise/views/AIObservability/experimentRoutes";
import onlineEvalsService, {
  type EvalJob,
  type Provider,
  type Scorer,
  type ScoreConfig,
} from "@/services/online-evals.service";
import { dataTypeOf, entityId, statusOf } from "../utils/evalEntity";
import { useScorerRuns, type RunRow, type ScorerRunsWindow } from "../composables/useScorerRuns";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import {
  ALL_AGENTS_VALUE,
  agentFilterKey,
  agentFilterLabel,
  type AgentFilterSelection,
} from "../utils/agentFilterSql";

const props = defineProps<{
  row: Scorer;
  providers: Provider[];
  scoreConfigs: ScoreConfig[];
  jobs: EvalJob[];
}>();

const emit = defineEmits<{
  (e: "close"): void;
  (e: "view-job", row: EvalJob): void;
}>();

const { t } = useI18nTyped();
const store = useStore();
const router = useRouter();
const orgId = computed(() => store.state.selectedOrganization?.identifier ?? "default");

type TabId = "configuration" | "versions" | "runs" | "usedBy";
const activeTab = ref<TabId>("configuration");

function valueOf<T = any>(row: any, camel: string, snake: string): T | undefined {
  if (row == null) return undefined;
  return row[camel] ?? row[snake];
}

const scorerType = computed<"llm_judge" | "remote" | "code">(() => {
  const raw = valueOf<string>(props.row, "scorerType", "scorer_type") ?? "llm_judge";
  return raw === "remote" || raw === "code" ? raw : "llm_judge";
});

const params = computed<Record<string, any>>(() => props.row.params ?? {});

const provider = computed<Provider | null>(() => {
  const providerId = params.value.provider_id ?? params.value.providerId;
  if (!providerId) return null;
  return props.providers.find((p) => p.id === providerId) ?? null;
});

const judgeModel = computed<string>(() => params.value.model ?? params.value.judge_model ?? "");

const remoteEndpoint = computed<string>(() => params.value.endpoint ?? params.value.url ?? "");

const producesId = computed(
  () => valueOf<string>(props.row, "producesScoreConfigId", "produces_score_config_id") ?? null,
);

const producesConfig = computed<ScoreConfig | null>(() => {
  if (!producesId.value) return null;
  return props.scoreConfigs.find((c) => entityId(c) === producesId.value) ?? null;
});

// Drawer open state — starts open (the parent mounts this only when a scorer is
// selected). Any dismiss path (× button, Escape, overlay click) flows through
// ODrawer's update:open(false) → we forward `close` to the parent, which
// unmounts us.
const open = ref(true);
function handleOpenChange(value: boolean) {
  open.value = value;
  if (!value) emit("close");
}

const variables = computed<string[]>(() => props.row.variables ?? []);

const templateTitle = computed(() =>
  scorerType.value === "llm_judge"
    ? t("onlineEvals.scorer.detail.promptSection")
    : scorerType.value === "code"
      ? t("codeScorer.functionSection")
      : t("onlineEvals.scorer.detail.requestTemplateSection"),
);

const outputSchemaPretty = computed<string>(() => {
  const schema = valueOf<any>(props.row, "outputSchema", "output_schema");
  if (!schema) return "";
  try {
    return JSON.stringify(schema, null, 2);
  } catch {
    return "";
  }
});

const usedByJobs = computed<EvalJob[]>(() => {
  const myId = entityId(props.row);
  return props.jobs.filter((job) => {
    if (!Array.isArray(job.scorers)) return false;
    return job.scorers.some((ref) => {
      if (typeof ref === "string") return ref === myId;
      return ref?.id === myId;
    });
  });
});

const versions = ref<Scorer[]>([]);
const versionsLoading = ref(false);

async function loadVersions() {
  versionsLoading.value = true;
  try {
    const list = await onlineEvalsService.scorers.versions(orgId.value, entityId(props.row));
    versions.value = [...list].sort((left, right) => right.version - left.version);
  } catch {
    // Without history the list still shows the version the drawer was opened with.
    versions.value = [props.row];
  } finally {
    versionsLoading.value = false;
  }
}
watch(
  () => [orgId.value, entityId(props.row), props.row.version],
  () => void loadVersions(),
  { immediate: true },
);

const experiments = ref<LlmExperiment[]>([]);
const experimentsLoading = ref(false);

// Best-effort: the jobs list still renders when the experiments request fails.
async function loadExperiments() {
  experimentsLoading.value = true;
  try {
    experiments.value = await queryClient.fetchQuery(experimentsBareListQuery(orgId.value));
  } catch {
    experiments.value = [];
  } finally {
    experimentsLoading.value = false;
  }
}
watch(orgId, () => void loadExperiments(), { immediate: true });

const usedByExperiments = computed<LlmExperiment[]>(() => {
  const myId = entityId(props.row);
  return experiments.value.filter((experiment) =>
    (experiment.scorers ?? []).some((ref) => ref.id === myId),
  );
});

const usedByCount = computed(() => usedByJobs.value.length + usedByExperiments.value.length);

const createdAt = computed<number | null>(() => {
  const v = valueOf<number>(props.row, "createdAt", "created_at");
  return typeof v === "number" ? v : null;
});

const updatedAt = computed<number | null>(() => {
  const v = valueOf<number>(props.row, "updatedAt", "updated_at");
  return typeof v === "number" ? v : null;
});

// — Tabs — no badge counts on Runs (the KPI strip already shows totalRuns).
const tabs = computed(() => [
  {
    id: "configuration" as TabId,
    label: t("onlineEvals.scorer.detail.tabs.configuration"),
    count: null as number | null,
  },
  {
    id: "versions" as TabId,
    label: t("onlineEvals.scorer.detail.tabs.versions"),
    count: versionsLoading.value ? null : versions.value.length,
  },
  {
    id: "runs" as TabId,
    label: t("onlineEvals.scorer.detail.tabs.runs"),
    count: null as number | null,
  },
  {
    id: "usedBy" as TabId,
    label: t("onlineEvals.scorer.detail.tabs.usedBy"),
    count: experimentsLoading.value ? null : usedByCount.value,
  },
]);

// — Runs window — backed by DateTimePickerDashboard.
const dateTimePickerRef = ref<{
  getConsumableDateTime: () => { startTime: number; endTime: number };
} | null>(null);
const selectedDate = ref<any>({
  valueType: "relative",
  startTime: null,
  endTime: null,
  relativeTimePeriod: "24h",
});

const dateWindow = ref<ScorerRunsWindow>({
  startUs: (Date.now() - 24 * 60 * 60 * 1000) * 1000,
  endUs: Date.now() * 1000,
});
const agents = ref<AgentFilterSelection[]>([]);
const agentKey = ref(ALL_AGENTS_VALUE);

const agentOptions = computed(() => [
  { label: t("onlineEvals.quality.allAgents"), value: ALL_AGENTS_VALUE },
  ...agents.value.map((agent) => ({
    label: raw(agentFilterLabel(agent)),
    value: agentFilterKey(agent),
  })),
]);

const selectedAgent = computed<AgentFilterSelection | null>(() => {
  if (agentKey.value === ALL_AGENTS_VALUE) return null;
  return agents.value.find((agent) => agentFilterKey(agent) === agentKey.value) ?? null;
});

async function loadAgents(force = false) {
  const { startUs, endUs } = dateWindow.value;
  try {
    const options = genAiAgentsQuery(orgId.value, startUs, endUs);
    // Agents appear as they emit spans and no write expires the list, so a user refresh forces.
    if (force) {
      await queryClient.invalidateQueries({
        queryKey: options.queryKey,
        exact: true,
        refetchType: "none",
      });
    }
    const response = await queryClient.fetchQuery(options);
    agents.value = response.agents;
    if (
      agentKey.value !== ALL_AGENTS_VALUE &&
      !agents.value.some((agent) => agentFilterKey(agent) === agentKey.value)
    ) {
      agentKey.value = ALL_AGENTS_VALUE;
    }
  } catch (err) {
    console.warn("Failed to load GenAI agents", err);
    agents.value = [];
    agentKey.value = ALL_AGENTS_VALUE;
  }
}

function syncDateWindow() {
  const picker = dateTimePickerRef.value;
  if (!picker) return;
  const dt = picker.getConsumableDateTime();
  if (dt && typeof dt.startTime === "number" && typeof dt.endTime === "number") {
    dateWindow.value = { startUs: dt.startTime, endUs: dt.endTime };
  }
}

watch(selectedDate, () => syncDateWindow(), { deep: true });
watch(
  dateWindow,
  () => {
    void loadAgents();
  },
  { immediate: true },
);
watch(orgId, () => {
  agentKey.value = ALL_AGENTS_VALUE;
  void loadAgents();
});

const runsEnabled = computed(() => activeTab.value === "runs");
// `_evaluator.attributes_scorer_id` stores the scorer's stable `entity_id`
// (the cross-version identifier), NOT the per-version row `id`. Filtering by
// `id` returns 0 runs even when runs exist; key off `entityId` so the KPIs and
// Runs table actually match the evaluator records.
const scorerIdRef = computed(() => entityId(props.row));

const {
  kpis,
  runs,
  isLoadingKpis,
  isLoadingRuns,
  refresh: refreshRunsData,
  cancel: cancelRunsData,
  lastRunAt: runsLastRunAt,
} = useScorerRuns(scorerIdRef, dateWindow, runsEnabled, selectedAgent);

async function refreshRuns() {
  syncDateWindow();
  // The window watcher's own read is not forced, and does not run at all when the window is unchanged.
  void loadAgents(true);
  await refreshRunsData();
}

// — OTable column definitions —
const runColumns = computed<OTableColumnDef<RunRow>[]>(() => [
  {
    id: "timestampMs",
    header: t("onlineEvals.scorer.detail.runs.col.time"),
    accessorKey: "timestampMs",
    sortable: true,
    size: 110,
    meta: { align: "left" },
  },
  {
    id: "jobId",
    header: t("onlineEvals.scorer.detail.runs.col.job"),
    accessorKey: "jobId",
    sortable: true,
    // Numeric size + `flex`: fills the leftover width AND stays resizable.
    // `size: "auto"` broke column-width computation and the resize grips.
    size: 220,
    meta: { align: "left", flex: true },
  },
  {
    id: "targetSpanId",
    header: t("onlineEvals.scorer.detail.runs.col.spanId"),
    accessorKey: "targetSpanId",
    sortable: true,
    size: 190,
    meta: { align: "left" },
  },
  {
    id: "targetTraceId",
    header: t("onlineEvals.scorer.detail.runs.col.traceId"),
    accessorKey: "targetTraceId",
    sortable: true,
    size: 230,
    meta: { align: "left" },
  },
  {
    id: "scoreDisplay",
    header: t("onlineEvals.scorer.detail.runs.col.score"),
    accessorKey: "scoreDisplay",
    sortable: false,
    size: 200,
    meta: { align: "left" },
  },
  {
    id: "latencyMs",
    header: t("onlineEvals.scorer.detail.runs.col.latency"),
    accessorKey: "latencyMs",
    sortable: true,
    size: 110,
    // Left-aligned to match the rest of the columns (a sortable header can't
    // right-align, so a right-aligned cell never lines up under the label).
    meta: { align: "left" },
  },
  {
    id: "status",
    header: t("onlineEvals.scorer.detail.runs.col.status"),
    accessorKey: "status",
    sortable: true,
    size: 110,
    meta: { align: "left" },
  },
]);

// — KPI strip —
const kpiStats = computed<StatItem[]>(() => {
  const k = kpis.value;
  return [
    {
      key: "totalRuns",
      label: t("onlineEvals.scorer.detail.kpis.totalRuns"),
      value: formatCount(k.totalRuns),
    },
    {
      key: "successRate",
      label: t("onlineEvals.scorer.detail.kpis.successRate"),
      value: k.successRate == null ? "—" : `${k.successRate.toFixed(1)}%`,
    },
    {
      key: "avgLatency",
      label: t("onlineEvals.scorer.detail.kpis.avgLatency"),
      value: formatLatency(k.avgLatencyMs),
    },
    {
      key: "usedBy",
      label: t("onlineEvals.scorer.detail.kpis.usedBy"),
      value: experimentsLoading.value ? "—" : String(usedByCount.value),
    },
  ];
});

// — Helpers —
function jobNameFor(jobId: string): string {
  if (!jobId) return t("onlineEvals.scorer.detail.runs.jobUnknown");
  const job = props.jobs.find((j) => String(j.id) === jobId);
  return job?.name ?? jobId;
}

function formatTimestamp(microsOrMs: number): string {
  return timestampToTimezoneDate(microsOrMs, store.state.timezone || "UTC", "yyyy-MM-dd HH:mm:ss");
}

function formatCount(n: number | null): string {
  if (n == null) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatLatency(ms: number | null): string {
  if (ms == null) return "—";
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

function relativeTime(timestampMs: number): string {
  const diff = Date.now() - timestampMs;
  if (diff < 0 || !Number.isFinite(diff)) return "—";
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return t("refreshButton.secondsAgo", { sec });
  const min = Math.floor(sec / 60);
  if (min < 60) return t("refreshButton.minutesAgo", { min });
  const hr = Math.floor(min / 60);
  if (hr < 24) return t("refreshButton.hoursAgo", { h: hr });
  const day = Math.floor(hr / 24);
  return t("onlineEvals.quality.overview.relativeTime.daysAgo", { day });
}
</script>
