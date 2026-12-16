<template>
  <ODrawer
    bleed
    :open="open"
    side="right"
    :width="70"
    :title="raw(row?.name)"
    :title-data-test="'eval-job-detail-name-badge'"
    :sub-title="t('onlineEvals.job.detail.eyebrow')"
    data-test="eval-job-detail"
    @update:open="handleOpenChange"
  >
    <template #header-right>
      <DateTimePickerDashboard
        ref="dateTimePickerRef"
        v-model="selectedDate"
        :auto-apply-dashboard="true"
        calendar-presets
        class="flex-none"
        data-test="eval-job-detail-window"
      />
      <AiRefreshControls
        data-test="eval-job-detail"
        in-drawer
        :is-loading="isLoadingKpis || isLoadingRuns"
        :last-run-at="runsLastRunAt"
        size="header"
        @refresh="refreshAll"
        @cancel="cancelRunsData"
      />
    </template>
    <div class="flex h-full min-h-0 flex-col">
      <OStatStrip
        :items="kpiStats"
        :loading="isLoadingKpis"
        :reset-key="jobIdRef"
        label-top
        class="px-page-edge shrink-0 py-3"
        data-test="eval-job-detail-kpis"
      />

      <OTabs
        :model-value="activeTab"
        bordered
        class="px-page-edge flex-shrink-0"
        data-test="eval-job-detail-tabs"
        @update:model-value="activeTab = $event as TabId"
      >
        <OTab
          v-for="tab in tabs"
          :key="tab.id"
          :name="tab.id"
          :label="tab.label"
          :data-test="`eval-job-detail-tab-${tab.id}`"
        />
      </OTabs>

      <!-- Sections own the inset so the Runs/Failures tables stay full-bleed. -->
      <div
        class="flex min-h-0 flex-1 flex-col gap-4 overflow-auto pt-3"
        :class="{ 'pb-4': activeTab === 'configuration' }"
      >
        <!-- v-show keeps the agent filter mounted across tab switches. -->
        <div
          v-show="tableEnabled"
          class="px-page-edge flex flex-wrap items-center justify-end gap-2"
        >
          <div class="w-56 flex-shrink-0">
            <OSelect
              v-model="agentKey"
              :options="agentOptions"
              labelKey="label"
              valueKey="value"
              class="rounded-default w-full"
              data-test="eval-job-detail-runs-agent-filter"
            />
          </div>
        </div>

        <template v-if="activeTab === 'configuration'">
          <section class="px-page-edge flex flex-col gap-2">
            <OText variant="card-title">
              {{ t("onlineEvals.job.detail.targetSection") }}
            </OText>
            <ODescriptionList dense label-width="narrow">
              <ODescriptionItem :label="t('onlineEvals.job.detail.streamLabel')">
                {{ row.stream }}
              </ODescriptionItem>
              <ODescriptionItem :label="t('onlineEvals.job.detail.streamTypeLabel')">
                {{ streamType }}
              </ODescriptionItem>
              <ODescriptionItem :label="t('onlineEvals.job.detail.targetScopeLabel')">
                {{ targetScopeLabel }}
              </ODescriptionItem>
              <template v-if="completionWindow">
                <ODescriptionItem :label="t('onlineEvals.job.detail.idleWindowLabel')">
                  {{ completionWindow.idleWindowSecs
                  }}{{ t("onlineEvals.job.detail.secondsSuffix") }}
                </ODescriptionItem>
                <ODescriptionItem :label="t('onlineEvals.job.detail.maxAgeLabel')">
                  {{ completionWindow.maxAgeSecs }}{{ t("onlineEvals.job.detail.secondsSuffix") }}
                </ODescriptionItem>
              </template>
            </ODescriptionList>
            <OCodeBlock
              :code="filterText || t('onlineEvals.job.detail.filterEmpty')"
              lang="text"
              chrome="editor"
              :filename="t('onlineEvals.job.detail.filterLabel')"
              :highlight="false"
              :copyable="Boolean(filterText)"
              wrap
              padded
              :max-lines="10"
              class="my-0!"
              data-test="eval-job-detail-filter"
            />
          </section>

          <section class="px-page-edge flex flex-col gap-2">
            <OText variant="card-title" class="flex items-center gap-1.5">
              {{ t("onlineEvals.job.detail.scorersSection") }}
              <OTag type="fieldTag" value="soft">{{ resolvedScorers.length }}</OTag>
            </OText>
            <OEmptyState
              v-if="resolvedScorers.length === 0"
              size="inline"
              :title="t('onlineEvals.job.detail.scorersEmpty')"
              data-test="eval-job-detail-scorers-empty"
            />
            <ul v-else class="m-0 flex list-none flex-col gap-2 p-0">
              <li v-for="item in resolvedScorers" :key="item.id">
                <OButton
                  variant="ghost"
                  class="group bg-card-bg! rounded-default! border-text-secondary/16! enabled:hover:border-accent/35! h-auto! w-full justify-start! gap-3! border! px-3! py-2!"
                  :data-test="`eval-job-detail-scorer-item-${item.name}`"
                  :disabled="!findScorerById(item.id)"
                  @click="onScorerClick(item.id)"
                >
                  <div class="flex min-w-0 flex-1 flex-col items-start gap-1">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="text-text-heading font-semibold">{{ item.name }}</span>
                      <OTag
                        v-if="item.scorerTypeLabel"
                        type="scorerType"
                        :value="item.scorerType"
                      />
                      <OTag type="fieldTag" value="soft"
                        >{{ t("onlineEvals.job.detail.versionPrefix") }}{{ item.version }}</OTag
                      >
                    </div>
                    <div
                      v-if="item.scoreConfigName"
                      class="text-text-secondary flex flex-wrap items-center gap-1.5 text-xs font-normal"
                    >
                      <span>{{ t("onlineEvals.job.detail.producesPrefix") }}</span>
                      <span class="text-text-body font-semibold">{{ item.scoreConfigName }}</span>
                      <template v-if="item.scoreConfigDataType">
                        <span>·</span>
                        <span>{{ item.scoreConfigDataType }}</span>
                      </template>
                      <template v-if="item.scoreConfigRangeText">
                        <span>·</span>
                        <span>{{ item.scoreConfigRangeText }}</span>
                      </template>
                    </div>
                  </div>
                  <OIcon
                    name="chevron-right"
                    size="sm"
                    class="text-text-secondary group-hover:text-accent shrink-0 opacity-50 group-hover:opacity-100"
                  />
                </OButton>
              </li>
            </ul>
          </section>

          <section class="px-page-edge flex flex-col gap-2">
            <OText variant="card-title">
              {{ t("onlineEvals.job.detail.samplingSection") }}
            </OText>
            <ODescriptionList dense label-width="narrow">
              <ODescriptionItem :label="t('onlineEvals.job.detail.samplingModeLabel')">
                {{ samplingModeLabel }}
              </ODescriptionItem>
              <ODescriptionItem :label="t('onlineEvals.job.detail.samplingValueLabel')">
                <template v-if="samplingValue != null">{{ samplingValue }}</template>
              </ODescriptionItem>
              <ODescriptionItem :label="t('evalSpend.budget.label')">
                <span data-test="eval-job-detail-budget">{{
                  row.budget
                    ? `${formatUsd(row.budget.dailyUsd)} · ${t(`evalSpend.budget.actions.${row.budget.onReach}.label`)}`
                    : "—"
                }}</span>
              </ODescriptionItem>
            </ODescriptionList>
          </section>

          <section class="px-page-edge flex flex-col gap-2">
            <OText variant="card-title">
              {{ t("onlineEvals.job.detail.metadataSection") }}
            </OText>
            <ODescriptionList dense label-width="narrow">
              <ODescriptionItem :label="t('onlineEvals.job.detail.versionLabel')">
                {{ t("onlineEvals.job.detail.versionPrefix") }}{{ row.version }}
              </ODescriptionItem>
              <ODescriptionItem :label="t('onlineEvals.job.detail.pipelineLabel')">
                <template v-if="pipelineId">{{ pipelineId }}</template>
              </ODescriptionItem>
              <ODescriptionItem :label="t('onlineEvals.job.detail.createdLabel')">
                <template v-if="createdAt">{{ formatTimestamp(createdAt) }}</template>
              </ODescriptionItem>
              <ODescriptionItem :label="t('onlineEvals.job.detail.updatedLabel')">
                <template v-if="updatedAt">{{ formatTimestamp(updatedAt) }}</template>
              </ODescriptionItem>
            </ODescriptionList>
          </section>
        </template>

        <!-- Runs -->
        <template v-else-if="activeTab === 'runs'">
          <OTable
            data-test="eval-job-detail-runs-table"
            :enable-column-resize="true"
            :persist-columns="true"
            table-id="eval-job-runs"
            :data="runs"
            :columns="runColumns"
            row-key="id"
            :loading="isLoadingRuns"
            :loading-reset-key="jobIdRef"
            :show-global-filter="false"
            :show-footer="false"
            :page-size="20"
            :page-size-options="[20, 50, 100, 250, 500]"
            :empty-message="t('onlineEvals.job.detail.runs.empty')"
            show-index
            width="100%"
            class="w-full"
            v-on="rowClickListeners"
          >
            <template #cell-timestampMs="{ row }">
              <span class="inline-flex items-center">
                <OTooltip v-if="tracesLock.locked.value" :content="tracesLock.lockedReason.value">
                  <span class="me-1.5 inline-flex">
                    <OIcon
                      name="lock"
                      class="text-icon-locked"
                      size="sm"
                      data-test="eval-job-detail-run-lock"
                    />
                  </span>
                </OTooltip>
                <span class="text-text-secondary">{{ relativeTime(row.timestampMs, t) }}</span>
              </span>
            </template>
            <template #cell-scorerId="{ row }">
              <span>{{ scorerNameFor(row.scorerId) }}</span>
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

        <JobWorkloadTab
          v-else-if="activeTab === 'workload'"
          :row="row"
          :date-window="dateWindow"
          :org-id="orgId"
          :refresh-token="refreshToken"
          @view-failures="activeTab = 'failures'"
        />

        <!-- Failures -->
        <template v-else-if="activeTab === 'failures'">
          <!-- Single failures table — filterable by agent. -->
          <OTable
            data-test="eval-job-detail-failures-table"
            :enable-column-resize="true"
            :persist-columns="true"
            table-id="eval-job-failures"
            :data="failures"
            :columns="runColumns"
            row-key="id"
            :loading="isLoadingRuns"
            :loading-reset-key="jobIdRef"
            :show-global-filter="false"
            :show-footer="false"
            :page-size="20"
            :page-size-options="[20, 50, 100, 250, 500]"
            :empty-message="t('onlineEvals.job.detail.failures.recentEmpty')"
            show-index
            width="100%"
            class="w-full"
            v-on="rowClickListeners"
          >
            <template #cell-timestampMs="{ row }">
              <span class="inline-flex items-center">
                <OTooltip v-if="tracesLock.locked.value" :content="tracesLock.lockedReason.value">
                  <span class="me-1.5 inline-flex">
                    <OIcon
                      name="lock"
                      class="text-icon-locked"
                      size="sm"
                      data-test="eval-job-detail-run-lock"
                    />
                  </span>
                </OTooltip>
                <span class="text-text-secondary">{{ relativeTime(row.timestampMs, t) }}</span>
              </span>
            </template>
            <template #cell-scorerId="{ row }">
              <span>{{ scorerNameFor(row.scorerId) }}</span>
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
      </div>
    </div>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { timestampToTimezoneDate } from "@/utils/timezone";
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
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import DateTimePickerDashboard from "@/components/DateTimePickerDashboard.vue";
import JobWorkloadTab from "./job/JobWorkloadTab.vue";
import AiRefreshControls from "@/enterprise/components/AIObservability/AiRefreshControls.vue";
import { genAiAgentsQuery } from "@/services/gen-ai-agent-mapping.queries";
import { queryClient } from "@/composables/query/queryClient";
import { useLicenseLock } from "@/composables/useFeatureLock";
import type {
  EvalJob,
  EvalTargetScope,
  Scorer,
  ScoreConfig,
} from "@/services/online-evals.service";
import { entityId, targetScopeOf } from "../utils/evalEntity";
import { relativeTime } from "../utils/evalFormat";
import { formatUsd } from "../utils/evalSpend";
import { normalizeJobFilterCondition } from "../utils/jobFilter";
import { buildConditionsString } from "@/utils/alerts/conditionsFormatter";
import { useEvalJobRuns, type JobRunRow, type JobRunsWindow } from "../composables/useEvalJobRuns";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import {
  ALL_AGENTS_VALUE,
  agentFilterKey,
  agentFilterLabel,
  type AgentFilterSelection,
} from "../utils/agentFilterSql";

const props = defineProps<{
  row: EvalJob;
  scorers: Scorer[];
  scoreConfigs: ScoreConfig[];
}>();

const emit = defineEmits<{
  (e: "close"): void;
  (e: "view-scorer", row: Scorer): void;
}>();

// Drawer open state — starts open (the parent mounts this only when a job is
// selected). Any dismiss path (× button, Escape, overlay click) flows through
// ODrawer's update:open(false) → we forward `close` to the parent, which
// unmounts us.
const open = ref(true);
function handleOpenChange(value: boolean) {
  open.value = value;
  if (!value) emit("close");
}

const { t } = useI18nTyped();
const router = useRouter();
const tracesLock = useLicenseLock("traces");
// Without a row-click listener OTable drops the pointer cursor, so locked rows stop looking clickable.
const rowClickListeners = computed(() =>
  tracesLock.locked.value ? {} : { rowClick: openEvaluationRun },
);
const store = useStore();
const orgId = computed(() => store.state.selectedOrganization?.identifier ?? "default");

type TabId = "configuration" | "runs" | "failures" | "workload";
const activeTab = ref<TabId>("configuration");

function valueOf<T = any>(row: any, camel: string, snake: string): T | undefined {
  if (row == null) return undefined;
  return row[camel] ?? row[snake];
}

const streamType = computed<string>(
  () => valueOf<string>(props.row, "streamType", "stream_type") ?? "traces",
);

const targetScope = computed<EvalTargetScope>(() => targetScopeOf(props.row));
const targetScopeLabel = computed(() => t(`onlineEvals.job.targetScopes.${targetScope.value}`));

const completionWindow = computed<{
  idleWindowSecs: number;
  maxAgeSecs: number;
} | null>(() => {
  const cfg =
    targetScope.value === "trace"
      ? valueOf<any>(props.row, "traceConfig", "trace_config")
      : targetScope.value === "session"
        ? valueOf<any>(props.row, "sessionConfig", "session_config")
        : null;
  if (!cfg) return null;
  return {
    idleWindowSecs: Number(valueOf<any>(cfg, "idleWindowSecs", "idle_window_secs") ?? 0),
    maxAgeSecs: Number(valueOf<any>(cfg, "maxAgeSecs", "max_age_secs") ?? 0),
  };
});

const normalizedFilter = computed(() => {
  const raw = valueOf<any>(props.row, "filterCondition", "filter_condition");
  return normalizeJobFilterCondition(raw);
});

const filterCondition = computed(() => normalizedFilter.value);

// Render the filter with the SAME formatter the alert UI uses, so a job's
// filter reads identically to an alert condition: a single inline expression
// with lowercase operators and nested groups in parentheses (no custom
// per-level layout). The job's `filter_condition` is the same V2 group
// structure alerts use, so it feeds straight into `buildConditionsString`.
const filterText = computed<string>(() => {
  const cond = filterCondition.value;
  if (!cond) return "";
  const body = buildConditionsString(cond, {
    sqlMode: false,
    addWherePrefix: false,
    formatValues: false,
  });
  return body ? `if ${body}` : "";
});

const samplingMode = computed(
  () => valueOf<string>(props.row, "samplingMode", "sampling_mode") ?? "all",
);

const samplingValue = computed(() => valueOf<any>(props.row, "samplingValue", "sampling_value"));

const samplingModeLabel = computed(() => {
  if (samplingMode.value === "rate") return t("onlineEvals.job.detail.samplingRate");
  if (samplingMode.value === "count") return t("onlineEvals.job.detail.samplingCount");
  return t("onlineEvals.job.detail.samplingAll");
});

interface ResolvedScorer {
  id: string;
  name: string;
  version: number;
  scoreConfigName: string;
  scoreConfigDataType: string;
  scoreConfigRangeText: string;
  scorerType: "llm_judge" | "remote" | "code" | "unknown";
  scorerTypeLabel: string;
}

function describeScoreConfig(cfg: ScoreConfig | null): {
  dataType: string;
  rangeText: string;
} {
  if (!cfg) return { dataType: "", rangeText: "" };
  const dataType = String(valueOf<string>(cfg, "dataType", "data_type") ?? "");
  if (dataType === "numeric") {
    const range: any = valueOf<any>(cfg, "numericRange", "numeric_range") ?? {};
    if (range && range.min != null && range.max != null) {
      return { dataType, rangeText: `${range.min}–${range.max}` };
    }
    return { dataType, rangeText: "" };
  }
  if (dataType === "categorical") {
    const cats: string[] = Array.isArray((cfg as any).categories) ? (cfg as any).categories : [];
    const text =
      cats.length > 0
        ? cats.length <= 3
          ? cats.join(" · ")
          : `${cats.slice(0, 3).join(" · ")} +${cats.length - 3}`
        : "";
    return { dataType, rangeText: text };
  }
  if (dataType === "boolean") {
    return { dataType, rangeText: "true / false" };
  }
  return { dataType, rangeText: "" };
}

const resolvedScorers = computed<ResolvedScorer[]>(() => {
  if (!Array.isArray(props.row.scorers)) return [];
  return props.row.scorers.map((ref): ResolvedScorer => {
    const refId = typeof ref === "string" ? ref : (ref?.id ?? "");
    const refVersion = typeof ref === "object" ? (ref?.version ?? null) : null;
    const found = props.scorers.find((s) => entityId(s) === refId);
    if (!found) {
      return {
        id: refId,
        name: refId || t("onlineEvals.job.detail.scorerUnknown"),
        version: refVersion ?? 0,
        scoreConfigName: "",
        scoreConfigDataType: "",
        scoreConfigRangeText: "",
        scorerType: "unknown",
        scorerTypeLabel: "",
      };
    }
    const cfgId = valueOf<string>(found, "producesScoreConfigId", "produces_score_config_id");
    const cfg = cfgId ? (props.scoreConfigs.find((c) => entityId(c) === cfgId) ?? null) : null;
    const cfgMeta = describeScoreConfig(cfg);
    const rawType = valueOf<string>(found, "scorerType", "scorer_type") ?? "llm_judge";
    const scorerType: ResolvedScorer["scorerType"] =
      rawType === "remote" || rawType === "code" ? rawType : "llm_judge";
    return {
      // Use the resolved scorer's stable entity_id so downstream lookups
      // (findScorerById, onScorerClick) consistently match against
      // `entityId(s)`. Using the raw `found.id` here breaks when entity_id
      // differs from id (the common case for versioned rows).
      id: entityId(found),
      name: found.name,
      version: refVersion ?? found.version,
      scoreConfigName: cfg?.name ?? "",
      scoreConfigDataType: cfgMeta.dataType,
      scoreConfigRangeText: cfgMeta.rangeText,
      scorerType,
      scorerTypeLabel:
        scorerType === "remote"
          ? t("onlineEvals.job.detail.scorerTypeRemote")
          : scorerType === "code"
            ? t("codeScorer.typeTitle")
            : t("onlineEvals.job.detail.scorerTypeLlmJudge"),
    };
  });
});

// `_evaluator.attributes_scorer_id` stores the scorer's stable `entity_id`
// (the cross-version identifier), NOT the per-version row `id`. Match on
// `entityId(s)` so the lookup resolves to the scorer name — matching `s.id`
// fails whenever entity_id differs from id (the common versioned case), which
// left the Runs table showing the raw id instead of the scorer name.
function scorerNameFor(refId: string): string {
  if (!refId) return t("onlineEvals.job.detail.runs.scorerUnknown");
  const found = props.scorers.find((s) => entityId(s) === refId);
  return found?.name ?? refId;
}

// Config-tab scorer cards key off `resolvedScorers[].id`, which is the scorer's
// stable `entity_id` (see resolvedScorers). Match on `entityId(s)` here too —
// matching the per-version row `id` instead leaves the card disabled whenever
// entity_id differs from id (the common case for versioned scorers).
function findScorerById(refId: string): Scorer | null {
  return props.scorers.find((s) => entityId(s) === refId) ?? null;
}

function onScorerClick(refId: string) {
  const scorer = findScorerById(refId);
  if (scorer) emit("view-scorer", scorer);
}

const pipelineId = computed<string>(
  () => valueOf<string>(props.row, "pipelineId", "pipeline_id") ?? "",
);

const createdAt = computed<number | null>(() => {
  const v = valueOf<number>(props.row, "createdAt", "created_at");
  return typeof v === "number" ? v : null;
});

const updatedAt = computed<number | null>(() => {
  const v = valueOf<number>(props.row, "updatedAt", "updated_at");
  return typeof v === "number" ? v : null;
});

// — Tabs — no badge counts on Runs / Failures (the KPI strip already shows
// these numbers at the top of every tab in eval job list).
const tabs = computed(() => [
  {
    id: "configuration" as TabId,
    label: t("onlineEvals.job.detail.tabs.configuration"),
  },
  { id: "runs" as TabId, label: t("onlineEvals.job.detail.tabs.runs") },
  { id: "failures" as TabId, label: t("onlineEvals.job.detail.tabs.failures") },
  { id: "workload" as TabId, label: t("evalWorkload.tab") },
]);

// — Runs / Failures window — backed by DateTimePickerDashboard.
const dateTimePickerRef = ref<{
  getConsumableDateTime: () => { startTime: number; endTime: number };
} | null>(null);
const selectedDate = ref<any>({
  valueType: "relative",
  startTime: null,
  endTime: null,
  relativeTimePeriod: "24h",
});

const dateWindow = ref<JobRunsWindow>({
  startUs: (Date.now() - 24 * 60 * 60 * 1000) * 1000,
  endUs: Date.now() * 1000,
});
const agents = ref<AgentFilterSelection[]>([]);
const agentKey = ref(ALL_AGENTS_VALUE);

const agentOptions = computed(() => [
  { label: t("traces.allAgents"), value: ALL_AGENTS_VALUE },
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

// The DateTimePicker emits `update:modelValue` on apply; sync the resolved
// window on every change so the queries refire.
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

const tableEnabled = computed(() => activeTab.value === "runs" || activeTab.value === "failures");
const jobIdRef = computed(() => String(props.row.id ?? ""));

const {
  kpis,
  runs,
  failures,
  isLoadingKpis,
  isLoading: isLoadingRuns,
  refresh: refreshRunsData,
  cancel: cancelRunsData,
  lastRunAt: runsLastRunAt,
} = useEvalJobRuns(jobIdRef, dateWindow, tableEnabled, selectedAgent);

function openEvaluationRun(run: JobRunRow) {
  if (!run.evaluatorTraceId || tracesLock.locked.value) return;
  const timestampUs = run.timestampMs > 0 ? run.timestampMs * 1000 : 0;
  router
    .push({
      name: "traceDetails",
      query: {
        stream: "_evaluator",
        trace_id: run.evaluatorTraceId,
        span_id: run.id,
        from: timestampUs ? Math.max(0, timestampUs - 60_000_000) : dateWindow.value.startUs,
        to: timestampUs ? timestampUs + 3_600_000_000 : dateWindow.value.endUs,
        org_identifier: orgId.value,
      },
    })
    .catch(() => {});
}

const refreshToken = ref(0);

async function refreshAll() {
  syncDateWindow();
  refreshToken.value++;
  // The window watcher's own read is not forced, and does not run at all when the window is unchanged.
  void loadAgents(true);
  await refreshRunsData();
}

// — KPI strip —
const kpiStats = computed<StatItem[]>(() => {
  const k = kpis.value;
  return [
    {
      key: "totalRuns",
      label: t("onlineEvals.job.detail.kpis.totalRuns"),
      value: formatCount(k.totalRuns),
    },
    {
      key: "successRate",
      label: t("onlineEvals.job.detail.kpis.successRate"),
      value: k.successRate == null ? "—" : `${k.successRate.toFixed(1)}%`,
    },
    {
      key: "avgLatency",
      label: t("onlineEvals.job.detail.kpis.avgLatency"),
      value: formatLatency(k.avgLatencyMs),
    },
    {
      key: "scorers",
      label: t("onlineEvals.job.detail.kpis.scorers"),
      value: String(resolvedScorers.value.length),
    },
  ];
});

// — OTable column definitions —
const runColumns = computed<OTableColumnDef<JobRunRow>[]>(() => [
  {
    id: "timestampMs",
    header: t("onlineEvals.job.detail.runs.col.time"),
    accessorKey: "timestampMs",
    sortable: true,
    size: 110,
    meta: { align: "left" },
  },
  {
    id: "scorerId",
    header: t("onlineEvals.job.detail.runs.col.scorer"),
    accessorKey: "scorerId",
    sortable: true,
    // Numeric size + `flex`: this column fills the leftover width AND stays
    // resizable. `size: "auto"` is not a valid size — it broke column-width
    // computation (header/body misalignment) and the resize grips.
    size: 220,
    meta: { align: "left", flex: true },
  },
  {
    id: "targetSpanId",
    header: t("onlineEvals.job.detail.runs.col.spanId"),
    accessorKey: "targetSpanId",
    sortable: true,
    size: 190,
    meta: { align: "left" },
  },
  {
    id: "targetTraceId",
    header: t("onlineEvals.job.detail.runs.col.traceId"),
    accessorKey: "targetTraceId",
    sortable: true,
    size: 230,
    meta: { align: "left" },
  },
  {
    id: "scoreDisplay",
    header: t("onlineEvals.job.detail.runs.col.score"),
    accessorKey: "scoreDisplay",
    sortable: false,
    size: 200,
    meta: { align: "left" },
  },
  {
    id: "latencyMs",
    header: t("onlineEvals.job.detail.runs.col.latency"),
    accessorKey: "latencyMs",
    sortable: true,
    size: 110,
    // Left-aligned to match the rest of the columns. A sortable header can't
    // right-align (its flex-1 sort wrapper overrides justify-end), so a
    // right-aligned cell would never line up under the header label.
    meta: { align: "left" },
  },
  {
    id: "status",
    header: t("onlineEvals.job.detail.runs.col.status"),
    accessorKey: "status",
    sortable: true,
    size: 110,
    meta: { align: "left" },
  },
]);

// — Helpers —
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
</script>
