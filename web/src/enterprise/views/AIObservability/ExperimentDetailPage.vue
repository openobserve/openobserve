<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <OPageLayout
    data-test="ai-experiment-detail-page"
    :title="raw(detail?.experiment.name ?? '')"
    icon="science"
    :back="backTarget"
    bleed
  >
    <template #actions>
      <OTag
        v-if="detail"
        size="sm"
        :variant="statusVariant(detail.experiment.status, 'eval').variant"
      >
        {{ experimentStatusLabel(detail.experiment.status, t) }}
      </OTag>
      <OButton
        v-if="detail?.experiment.executionStatus === 'running'"
        size="sm"
        variant="outline"
        :disabled="acting"
        data-test="ai-experiment-detail-cancel"
        @click="cancelExperiment"
      >
        {{ t("aiObservability.experiments.cancel") }}
      </OButton>
      <OButton
        v-else-if="detail?.experiment.executionStatus === 'failed' || failedSlotCount > 0"
        size="sm"
        variant="outline"
        :disabled="acting || slotRetryActive"
        data-test="ai-experiment-detail-retry"
        @click="retryExperiment"
      >
        {{ t("aiObservability.experiments.detail.retryFailed") }}
      </OButton>
    </template>
    <template #actions-overflow>
      <OButton
        v-if="detail?.experiment.task.type === 'inline_prompt'"
        size="sm"
        variant="outline"
        data-test="ai-experiment-detail-save-prompt"
        @click="savePromptOpen = true"
      >
        {{ t("aiObservability.experiments.detail.saveAsPrompt") }}
      </OButton>
      <OButton
        v-else-if="detail?.experiment.task.type === 'prompt_ref'"
        size="sm"
        variant="outline"
        data-test="ai-experiment-detail-open-prompt"
        @click="openManagedPrompt"
      >
        {{ t("aiObservability.experiments.detail.openPrompt") }}
      </OButton>
      <OButton
        size="sm"
        variant="outline"
        :disabled="!detail"
        data-test="ai-experiment-detail-compare"
        @click="comparePickerOpen = true"
      >
        {{ t("aiObservability.experiments.detail.compare") }}
      </OButton>
      <OButton
        size="sm"
        variant="outline"
        :disabled="acting || !detail"
        data-test="ai-experiment-detail-clone"
        @click="cloneExperiment"
      >
        {{ t("aiObservability.experiments.clone") }}
      </OButton>
    </template>

    <template v-if="detail" #subnav>
      <div
        class="px-page-edge flex flex-wrap items-center gap-x-4 gap-y-2 py-2"
        data-test="ai-experiment-detail-meta"
      >
        <div class="flex min-w-0 items-center gap-1.5">
          <span class="text-2xs text-text-secondary font-semibold">
            {{ t("aiObservability.experiments.detail.metaLabels.dataset") }}
          </span>
          <OTruncatedText
            class="text-text-secondary text-xs"
            data-test="ai-experiment-detail-dataset"
          >
            {{ datasetLabel }}
          </OTruncatedText>
        </div>

        <OSeparator vertical class="h-4 max-md:hidden" />

        <div class="flex min-w-0 items-center gap-1.5">
          <span class="text-2xs text-text-secondary font-semibold">
            {{ t("aiObservability.experiments.detail.metaLabels.task") }}
          </span>
          <span class="text-text-secondary truncate text-xs">
            {{ t(`aiObservability.experiments.detail.taskType.${detail.experiment.task.type}`) }}
          </span>
        </div>

        <template v-if="taskModel">
          <OSeparator vertical class="h-4 max-md:hidden" />
          <div class="flex min-w-0 items-center gap-1.5">
            <span class="text-2xs text-text-secondary font-semibold">
              {{ t("aiObservability.experiments.detail.metaLabels.model") }}
            </span>
            <OTruncatedText class="text-text-secondary text-xs">{{
              raw(taskModel)
            }}</OTruncatedText>
          </div>
        </template>

        <OSeparator vertical class="h-4 max-md:hidden" />

        <div class="flex min-w-0 items-center gap-1.5">
          <span class="text-2xs text-text-secondary font-semibold">
            {{ t("aiObservability.experiments.detail.metaLabels.run") }}
          </span>
          <span class="text-text-secondary truncate text-xs">{{ runSummary }}</span>
        </div>
      </div>
    </template>

    <div class="flex h-full min-h-0 flex-col max-md:overflow-y-auto">
      <OBanner
        v-if="failureBanner"
        variant="error-soft"
        icon="error-outline"
        inline-actions
        class="mx-page-edge mt-2.5 shrink-0"
        data-test="ai-experiment-detail-failure-banner"
      >
        <div class="flex min-w-0 flex-col gap-0.5">
          <span class="font-semibold" data-test="ai-experiment-detail-failure-title">
            {{
              t("aiObservability.experiments.detail.failureBanner.title", {
                failed: failureBanner.failed,
                total: failureBanner.total,
                cause: failureBanner.kindLabel,
              })
            }}
          </span>
          <span class="text-xs break-words" data-test="ai-experiment-detail-failure-cause">
            {{
              t("aiObservability.experiments.detail.failureBanner.cause", {
                count: failureBanner.count,
                message: failureBanner.message,
              })
            }}
            <template v-if="failureBanner.moreCauses > 0">
              {{
                t("aiObservability.experiments.detail.failureBanner.moreCauses", {
                  count: failureBanner.moreCauses,
                })
              }}
            </template>
          </span>
        </div>
        <template v-if="failureBanner.providerTask" #actions>
          <OButton
            size="sm"
            variant="outline"
            data-test="ai-experiment-detail-failure-open-providers"
            @click="router.push({ name: 'llmProviders' })"
          >
            {{ t("aiObservability.experiments.detail.failureBanner.openProviders") }}
          </OButton>
        </template>
      </OBanner>
      <!-- Below lg the row wraps; growing cards fill each line, so no row ends ragged. -->
      <KpiCardRow v-if="metricCards.length" class="px-page-edge shrink-0 py-2.5 max-lg:[&>*]:grow">
        <KpiCard
          v-for="card in metricCards"
          :key="card.key"
          :label="card.label"
          :icon="card.icon"
          :as="isMetricCardActionable(card) ? 'button' : 'div'"
          :type="isMetricCardActionable(card) ? 'button' : undefined"
          :aria-pressed="isMetricCardActionable(card) ? highDispersionOnly : undefined"
          :class="{
            'focus-visible:ring-button-outline-hover-border cursor-pointer text-left focus-visible:ring-3':
              isMetricCardActionable(card),
            'ring-button-outline-hover-border ring-2':
              isMetricCardActionable(card) && highDispersionOnly,
          }"
          :data-test="card.dataTest"
          @click="handleMetricCardClick(card)"
        >
          <template #value>
            <span class="text-text-secondary text-2xl leading-none font-bold">
              {{ raw(card.value) }}
            </span>
            <span v-if="card.unit" class="text-compact text-text-secondary font-semibold">
              {{ raw(card.unit) }}
            </span>
          </template>
          <template v-if="card.footer" #footer>
            <span class="text-3xs text-text-secondary font-medium">{{ raw(card.footer) }}</span>
          </template>
        </KpiCard>
      </KpiCardRow>

      <div class="min-h-0 flex-1 overflow-hidden max-md:min-h-104 max-md:shrink-0">
        <OTable
          :data="visibleRows"
          :columns="columns"
          row-key="rowKey"
          :loading="loading || rowsLoading"
          :loading-reset-key="experimentId"
          :show-global-filter="false"
          :default-columns="false"
          :enable-column-resize="true"
          :persist-columns="true"
          table-id="ai-experiment-detail-rows"
          pagination="client"
          width="100%"
          class="h-full w-full"
          data-test="ai-experiment-detail-table"
          @row-click="openRow"
        >
          <template #toolbar>
            <div class="flex flex-1 items-center gap-2 max-md:contents">
              <OSelect
                v-model="statusFilter"
                class="shrink-0 max-md:w-36"
                width="sm"
                :options="statusOptions"
                :placeholder="t('aiObservability.experiments.detail.statusFilterAll')"
                :searchable="false"
                clearable
                data-test="ai-experiment-detail-status-filter"
              />
              <OButton
                v-if="isMultiTrial"
                class="shrink-0"
                size="sm-toolbar"
                variant="outline"
                icon-left="swap-vert"
                :active="sortByDispersion"
                :aria-pressed="sortByDispersion"
                data-test="ai-experiment-detail-sort-dispersion"
                @click="toggleDispersionSort"
              >
                {{ t("aiObservability.experiments.detail.sortByDispersion") }}
              </OButton>
              <OInput
                v-model="rowSearch"
                class="min-w-0 flex-1 max-md:min-w-40"
                :placeholder="
                  t(
                    isMultiTrial
                      ? 'aiObservability.experiments.detail.searchInputPlaceholder'
                      : 'aiObservability.experiments.detail.searchPlaceholder',
                  )
                "
                clearable
                data-test="ai-experiment-detail-search"
              />
            </div>
          </template>

          <template #toolbar-trailing>
            <AiRefreshControls
              shortcut-id="aiExperimentResultsRefresh"
              data-test="ai-experiment-detail"
              :is-loading="loading || rowsLoading"
              :last-run-at="lastRunAt"
              @refresh="refresh()"
              @cancel="cancelReads"
            />
          </template>

          <template #cell-slotStatus="{ row }: { row: any }">
            <OTag
              size="sm"
              :variant="statusVariant(row.status, 'eval').variant"
              :label="experimentStatusLabel(row.status, t)"
              :data-test="`ai-experiment-row-status-${row.rowKey}`"
            />
          </template>

          <template #cell-input="{ row }: { row: any }">
            <span class="text-text-secondary truncate">{{ raw(row.input) }}</span>
          </template>

          <template #cell-output="{ row }: { row: any }">
            <span class="text-text-secondary truncate">
              {{ raw(row.output) }}
            </span>
          </template>

          <template #cell-trialCount="{ row }: { row: any }">
            <span class="text-text-secondary">{{ raw(row.trialLabel) }}</span>
          </template>

          <template #cell-dispersion="{ row }: { row: any }">
            <OTag
              v-if="row.highDispersion"
              size="sm"
              variant="warning"
              :label="
                raw(
                  `${t('aiObservability.experiments.detail.highDispersionBadge')} · ${row.dispersionLabel}`,
                )
              "
            />
            <span v-else class="text-text-secondary">{{ raw(row.dispersionLabel) }}</span>
          </template>

          <template #cell-errorMessage="{ row }: { row: any }">
            <OTruncatedText
              v-if="row.errorMessage"
              class="text-status-error-text text-xs"
              :data-test="`ai-experiment-row-error-${row.rowKey}`"
            >
              {{ raw(row.errorMessage) }}
            </OTruncatedText>
            <span v-else class="text-text-secondary">{{ raw("—") }}</span>
          </template>

          <template #cell-latency="{ row }: { row: any }">
            <span class="text-text-secondary">{{ raw(row.latency) }}</span>
          </template>

          <!-- Only boolean scores with a configured healthy value ever set
               row.violations[id] — everything else (numeric, categorical, or
               a boolean with no healthy value set yet) renders exactly as
               before: plain text, no false "everything is fine" green. -->
          <template v-for="id in scorerIds" :key="id" #[`cell-score:${id}`]="{ row }: { row: any }">
            <OTag
              v-if="row.violations[id]"
              size="sm"
              variant="error"
              :label="raw(row[`score:${id}`])"
              :data-test="`ai-experiment-score-violation-${row.rowKey}-${id}`"
            />
            <span v-else class="text-text-secondary">{{ raw(row[`score:${id}`]) }}</span>
          </template>

          <template #empty>
            <div class="flex items-center justify-center py-8">
              <OEmptyState size="hero" preset="no-experiments" />
            </div>
          </template>
        </OTable>
      </div>
    </div>

    <ExperimentComparePickerDialog
      v-if="detail"
      v-model:open="comparePickerOpen"
      :org-id="orgId"
      :experiment-id="detail.experiment.id"
      :dataset-id="detail.experiment.datasetId"
      @compare="openComparison"
    />

    <ExperimentRowDetailDrawer
      :open="rowDrawerOpen"
      :detail="selectedRowDetail"
      :retrying="retryingRow"
      @update:open="rowDrawerOpen = $event"
      @navigate="loadRowDetail"
      @retry="retryRowSlot"
      @trace="openTrace"
      @score-trace="openScoreTrace"
    />

    <SaveAsPromptDialog
      v-if="inlinePromptTask"
      v-model:open="savePromptOpen"
      :org-id="orgId"
      :payload="inlinePromptTask.messages"
      :config="inlinePromptConfig"
      type="chat"
      source="ui"
    />
  </OPageLayout>
</template>

<script setup lang="ts">
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import { formatCost as formatLlmCost } from "@/utils/llmUtils";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useRoute, useRouter, type RouteLocationRaw } from "vue-router";
import { useStore } from "vuex";
import { gt, raw, useI18nTyped, type I18nText } from "@/types/i18n";
import useSmartBack from "@/composables/useSmartBack";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import AiRefreshControls from "@/enterprise/components/AIObservability/AiRefreshControls.vue";
import { isLiveExperiment, useExperimentLivePoll } from "./experimentLivePoll";
import ExperimentComparePickerDialog from "@/enterprise/components/AIObservability/ExperimentComparePickerDialog.vue";
import KpiCard from "@/components/common/KpiCard.vue";
import KpiCardRow from "@/components/common/KpiCardRow.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import { statusVariant } from "@/lib/core/Table/cells/statusVariant";
import { experimentStatusLabel } from "./experimentStatus";
import { toast } from "@/lib/feedback/Toast/useToast";
import { type ScoreConfig } from "@/services/online-evals.service";
import { scoreConfigsQuery } from "@/services/online-evals.service.queries";
import { healthyBooleanValue } from "@/enterprise/components/onlineEvals/utils/qualitySummary";
import {
  cancelExperimentMutation,
  cloneExperimentMutation,
  retryExperimentMutation,
  retryExperimentSlotMutation,
} from "@/services/llm-experiments.queries";
import { experimentKeys } from "@/services/llm-experiments.querykeys";
import { queryClient } from "@/composables/query/queryClient";
import { useMutation } from "@tanstack/vue-query";
import llmExperimentsService, {
  type ExperimentDetail,
  type ExperimentExecution,
  type ExperimentResultRow,
  type ExperimentResultRowSort,
  type ExperimentResultSlot,
  type ExperimentRowDetail,
} from "@/services/llm-experiments.service";
import ExperimentRowDetailDrawer from "@/enterprise/components/AIObservability/ExperimentRowDetailDrawer.vue";
import SaveAsPromptDialog from "@/views/AIObservability/SaveAsPromptDialog.vue";
import { aiPromptsRoute } from "@/views/AIObservability/promptRoutes";
import type { PromptConfig } from "@/services/llm-prompts.service";
import {
  aiExperimentCompareRoute,
  aiExperimentCreateRoute,
  aiExperimentDetailRoute,
  aiExperimentsRoute,
} from "./experimentRoutes";
import { canCloneInForm } from "@/enterprise/components/AIObservability/ExperimentForm.schema";
import {
  durationLabel,
  durationUnit,
  formatDuration,
} from "@/enterprise/components/AIObservability/experimentRowContent";
import {
  experimentScoreSummaryValue,
  openExperimentTrace,
  openLocatedExperimentTrace,
} from "./experimentResults";
import { experimentCostText, scoreColumnLabel } from "./experimentDiscovery";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";

defineOptions({ name: "AIExperimentDetailPage" });

const { t } = useI18nTyped();
const store = useStore();
const route = useRoute();
const router = useRouter();

const orgId = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
const experimentId = computed<string>(() => String(route.params.id ?? ""));
const detail = ref<ExperimentDetail | null>(null);
const loading = ref(false);
const rowsLoading = ref(false);
const acting = ref(false);
const comparePickerOpen = ref(false);
const savePromptOpen = ref(false);
const inlinePromptTask = computed(() => {
  const task = detail.value?.experiment.task;
  return task?.type === "inline_prompt" ? task : null;
});
const inlinePromptConfig = computed<PromptConfig>(() => ({
  model: inlinePromptTask.value?.model ?? null,
  params: inlinePromptTask.value?.params ?? null,
  tools: null,
  responseFormat: null,
}));
// The server reads the whole run for every row page, so fewer pages cost less.
const LARGE_PAGES = { rows: 1_000, slots: 0 };
// What every server accepts: older ones, and newer ones when 1,000 rows hold too much output.
const SMALL_PAGES = { rows: 100, slots: 1 };
let pageSizes = LARGE_PAGES;
const resultRows = ref<ExperimentResultRow[]>([]);
const rowSearch = ref("");
const statusFilter = ref("");
const sortByDispersion = ref(false);
const highDispersionOnly = ref(false);
const rowDrawerOpen = ref(false);
const retryingRow = ref(false);
const slotRetryActive = ref(false);
const selectedRowDetail = ref<ExperimentRowDetail | null>(null);
const SLOT_RETRY_POLL_MS = 2_000;
const SLOT_RETRY_POLL_MAX_MS = 60_000;
// The trials with a retry under way, by row. The drawer may show another row meanwhile.
const retriedTrials = new Map<string, Set<number>>();
let slotRetryPollTimer: ReturnType<typeof setTimeout> | null = null;
let slotRetryPollDelay = SLOT_RETRY_POLL_MS;
let slotRetryPollGeneration = 0;
let slotRetryRead: AbortController | null = null;
let rowDetailRead: AbortController | null = null;
let rowDetailRun = 0;
let left = false;

// Real browser back when there's history to pop — returns to the Experiments
// list with whatever filter (e.g. a dataset) the user actually arrived
// through, not just the bare list. The fallback only fires with no history
// to pop (direct link / reload).
const { goBack: backToExperiments } = useSmartBack(() => aiExperimentsRoute(orgId.value));
const backTarget = computed(() => ({
  label: t("aiObservability.nav.experiments"),
  onClick: backToExperiments,
}));
const isMultiTrial = computed(() => (detail.value?.experiment.trialCount ?? 1) > 1);

/** Scorer columns come from the pinned scorers, so a run with two scorers gets
 *  two score columns exactly like the dataset grouping on the list page. */
const scorerIds = computed(() => (detail.value?.preview.pinnedScorers ?? []).map((s) => s.id));

// The shared per-org entry (`scoreConfigsQuery`): this page mounts fresh for
// every experiment opened, and every Score Config write invalidates the entry.
const scoreConfigs = ref<ScoreConfig[]>([]);
async function loadScoreConfigs() {
  const org = orgId.value;
  if (!org) return;
  try {
    const configs = await queryClient.fetchQuery(scoreConfigsQuery(org));
    if (org === orgId.value) scoreConfigs.value = configs;
  } catch {
    if (org !== orgId.value) return;
    // Non-fatal: without configs, boolean cells just render unhighlighted —
    // same as before this feature existed.
    scoreConfigs.value = [];
  }
}

/** scorerId -> the healthy boolean for its produced Score Config, when that
 *  config is boolean-typed and has one configured. `undefined` means "don't
 *  know" (non-boolean, no config found, or no healthy value set) — the cell
 *  renders plain in that case rather than guessing. */
const scorerHealthyBoolean = computed<Record<string, boolean | undefined>>(() => {
  const map: Record<string, boolean | undefined> = {};
  for (const summary of detail.value?.results.scoreSummaries ?? []) {
    if (!summary.scoreConfigId) continue;
    const config = scoreConfigs.value.find(
      (c) => c.entityId === summary.scoreConfigId || c.id === summary.scoreConfigId,
    );
    if (!config) continue;
    const healthy = healthyBooleanValue(config);
    if (healthy !== null) map[summary.scorerId] = healthy;
  }
  return map;
});

/** Score summaries carry the pinned Score Config name even before the first
 *  Score exists. Completed Score records remain a compatibility fallback. */
const scorerNames = computed<Record<string, string>>(() => {
  const names: Record<string, string> = {};
  const record = (raw: Record<string, unknown> | undefined) => {
    const id = String(raw?.scorer_id ?? raw?.scorerId ?? "");
    const name = String(raw?.name ?? "");
    if (id && name && !names[id]) names[id] = name;
  };
  for (const summary of detail.value?.results.scoreSummaries ?? []) {
    const name = summary.scoreConfigName || summary.name;
    if (summary.scorerId && name && !names[summary.scorerId]) {
      names[summary.scorerId] = name;
    }
  }
  for (const score of detail.value?.results.scores ?? []) record(score);
  return names;
});

const tableRows = computed(() =>
  resultRows.value.map((row) => {
    const scores: Record<string, string> = {};
    // Which score columns are a violated boolean policy on THIS row — set
    // only when the config's healthy value is known and this row disagrees
    // with it, so a normal (non-boolean, or unconfigured) score never lights
    // up red by accident.
    const violations: Record<string, boolean> = {};
    for (const id of scorerIds.value) {
      const summary = row.scoreSummaries.find((candidate) => candidate.scorerId === id);
      scores[`score:${id}`] = experimentScoreSummaryValue(summary?.value ?? null, row.trialCount);
      const healthy = scorerHealthyBoolean.value[id];
      const aggregate = summary?.value as Record<string, unknown> | null | undefined;
      if (healthy !== undefined && aggregate?.kind === "boolean") {
        const trueCount = Number(aggregate.trueCount ?? aggregate.true_count ?? 0);
        const falseCount = Number(aggregate.falseCount ?? aggregate.false_count ?? 0);
        const unhealthyCount = healthy ? falseCount : trueCount;
        if (unhealthyCount > 0) violations[id] = true;
      }
    }
    const maxDispersion = row.dispersion?.maxNormalized ?? null;
    return {
      ...row,
      ...scores,
      violations,
      rowKey: row.rowId,
      input: row.input ?? "—",
      output: row.output ?? "—",
      trialLabel: gt(
        "aiObservability.experiments.detail.trialCount",
        { count: row.trialCount },
        row.trialCount,
      ),
      latency: durationLabel(row.p50LatencyMs),
      dispersion: maxDispersion ?? -1,
      dispersionLabel: maxDispersion === null ? "—" : `${Math.round(maxDispersion * 100)}%`,
      highDispersion: row.dispersion?.high ?? false,
    };
  }),
);

const STATUS_FILTERS = [
  "pending",
  "running",
  "scoring",
  "completed",
  "skipped",
  "task_failed",
  "score_failed",
] as const;

const statusOptions = computed(() =>
  STATUS_FILTERS.map((status) => ({
    label: experimentStatusLabel(status, t),
    value: status,
  })),
);

const visibleRows = computed(() => {
  const term = rowSearch.value.trim().toLowerCase();
  return tableRows.value.filter((row) => {
    if (statusFilter.value && row.status !== statusFilter.value) return false;
    if (!term) return true;
    return `${searchText(row.input)} ${searchText(row.output)}`.toLowerCase().includes(term);
  });
});

// Inputs and outputs are often JSON objects; a template literal would search "[object Object]".
function searchText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

// Run-level: a page-local count would show or hide the action depending on
// which page happened to be loaded.
const failedSlotCount = computed(
  () => detail.value?.results.aggregateSummary?.incompleteTaskSlots ?? 0,
);

const hasRowErrors = computed(() => resultRows.value.some((row) => !!row.errorMessage));
const FAILURE_KINDS = new Set([
  "provider_auth",
  "rate_limited",
  "timeout",
  "provider_5xx",
  "parse_error",
  "mapping_error",
  "scorer_missing",
  "execution_error",
]);

/** The run's top failure cause, so a failed run says why before any row is
 *  opened. Causes are grouped server-side by error kind and the first line of
 *  the message, over every slot rather than this page of rows. */
const failureBanner = computed(() => {
  const results = detail.value?.results;
  const aggregate = results?.aggregateSummary;
  const top = aggregate?.failureCauses?.[0];
  if (!results || !aggregate || !top || aggregate.errorTaskSlots <= 0) return null;
  const kind = top.kind && FAILURE_KINDS.has(top.kind) ? top.kind : "unknown";
  const task = detail.value?.experiment.task;
  return {
    failed: aggregate.errorTaskSlots,
    total: results.taskOutcomes?.total ?? results.taskProgress?.total ?? aggregate.errorTaskSlots,
    kindLabel: t(`aiObservability.experiments.detail.failureKinds.${kind}`),
    message: top.message || t("aiObservability.experiments.detail.failureBanner.noMessage"),
    count: top.slotCount,
    moreCauses: Math.max(0, aggregate.failureCauseCount - 1),
    providerTask: task?.type === "inline_prompt" || task?.type === "prompt_ref",
  };
});

function openManagedPrompt() {
  const task = detail.value?.experiment.task;
  if (task?.type !== "prompt_ref") return;
  router.push(
    aiPromptsRoute(orgId.value, {
      entityId: task.id,
      version: task.version,
    }),
  );
}

// Built as parts rather than one interpolated sentence so a task without a
// model simply drops that segment instead of rendering a dash.
const taskModel = computed(() => {
  const task = detail.value?.experiment.task;
  return task && "model" in task ? (task.model ?? "") : "";
});

const datasetLabel = computed(() => {
  const experiment = detail.value?.experiment;
  if (!experiment) return raw("");
  return t("aiObservability.experiments.detail.datasetVersion", {
    dataset: experiment.datasetName ?? experiment.datasetId,
    version: experiment.datasetWriteVersion,
  });
});

const runSummary = computed(() => {
  const experiment = detail.value?.experiment;
  if (!experiment) return raw("");
  return t("aiObservability.experiments.detail.runSummary", {
    trials: gt(
      "aiObservability.experiments.detail.trialCount",
      { count: experiment.trialCount },
      experiment.trialCount,
    ),
    scorers: gt(
      "aiObservability.experiments.detail.scorerCount",
      { count: experiment.scorers.length },
      experiment.scorers.length,
    ),
  });
});

interface MetricCard {
  key: string;
  label: I18nText;
  value: string;
  unit?: string;
  footer?: string;
  icon: IconName;
  dataTest: string;
}

const metricCards = computed<MetricCard[]>(() => {
  const results = detail.value?.results;
  if (!results) return [];
  const aggregate = results.aggregateSummary;
  const task = results.taskProgress;
  const scoring = results.scoringProgress;
  const taskOutcomes = results.taskOutcomes;
  const scoreOutcomes = results.scoreOutcomes;
  const scoreDistribution = (results.scoreSummaries ?? []).reduce(
    (distribution, summary) => ({
      success: distribution.success + summary.sampleCount,
      failed: distribution.failed + summary.errorCount,
      pending: distribution.pending + summary.pendingCount,
      skipped: distribution.skipped + summary.skippedCount,
    }),
    { success: 0, failed: 0, pending: 0, skipped: 0 },
  );
  // Scoring stays one run-level card: per-scorer cards would grow the row
  // without bound (the API puts no cap on pinned scorers). Per-scorer values
  // live in the table columns.
  const cards: MetricCard[] = [];
  // Seconds once past a second: a raw "10449" costs the reader the magnitude and
  // overflows the tile. Unit rides beside the number, so it is never guessed at.
  const p50 = aggregate?.p50LatencyMs ?? null;
  const p50Unit = p50 === null ? undefined : durationUnit(p50);
  cards.push({
    key: "p50",
    label: t("aiObservability.experiments.detail.p50Latency"),
    value: p50 === null || p50Unit === undefined ? "—" : formatDuration(p50, p50Unit),
    unit: p50Unit,
    icon: "speed" as IconName,
    dataTest: "ai-experiment-detail-p50",
  });
  cards.push({
    key: "cost",
    label: t("aiObservability.experiments.detail.totalCost"),
    value: experimentCostText(aggregate?.totalCost, aggregate?.costIncomplete, t),
    footer: t(
      aggregate?.costIncomplete
        ? "aiObservability.experiments.detail.partialCostBreakdown"
        : "aiObservability.experiments.detail.costBreakdown",
      {
        task: formatCost(aggregate?.taskCost ?? aggregate?.totalCost, aggregate?.costIncomplete),
        scoring: formatCost(aggregate?.scoringCost, aggregate?.costIncomplete),
      },
    ),
    icon: "payments" as IconName,
    dataTest: "ai-experiment-detail-cost",
  });
  cards.push({
    key: "dispersion",
    label: t("aiObservability.experiments.detail.highDispersion"),
    value: String(results.dispersionSummary?.highDispersionRowCount ?? 0),
    footer: t("aiObservability.experiments.detail.highDispersionHint"),
    icon: "error-outline" as IconName,
    dataTest: "ai-experiment-detail-dispersion",
  });
  if (task) {
    // Succeeded over total: a failed slot is finished, not done, so counting
    // it as completed showed 56/56 with a check on a run where nothing worked.
    const failed = taskOutcomes?.failed ?? 0;
    cards.push({
      key: "progress",
      label: t("aiObservability.experiments.detail.tasks"),
      value: taskOutcomes
        ? `${taskOutcomes.succeeded}/${taskOutcomes.total}`
        : `${task.completed}/${task.total}`,
      footer: taskOutcomes
        ? t("aiObservability.experiments.detail.taskDistribution", taskOutcomes)
        : task.skipped
          ? t("aiObservability.experiments.detail.skippedCount", { count: task.skipped })
          : undefined,
      icon: (failed > 0 ? "error-outline" : "check-circle") as IconName,
      dataTest: "ai-experiment-detail-progress",
    });
  }
  const clientSummaries = results.clientScoreSummaries ?? [];
  if (scoring && (scoreOutcomes?.total || scoring.total > 0 || results.scoreSummaries?.length)) {
    cards.push({
      key: "scoring",
      label: t("aiObservability.experiments.detail.scores"),
      value: scoreOutcomes
        ? `${scoreOutcomes.completed}/${scoreOutcomes.total}`
        : `${scoring.completed}/${scoring.total}`,
      footer: scoreOutcomes
        ? t("aiObservability.experiments.detail.scoreOutcomeDistribution", scoreOutcomes)
        : t("aiObservability.experiments.detail.scoringDistribution", scoreDistribution),
      icon: "fact-check" as IconName,
      dataTest: "ai-experiment-detail-scoring",
    });
  } else if (clientSummaries.length) {
    // The platform scheduled no scoring, so there is no denominator: count what the code reported.
    cards.push({
      key: "scoring",
      label: t("aiObservability.experiments.detail.scores"),
      value: String(clientSummaries.reduce((total, summary) => total + summary.sampleCount, 0)),
      footer: t(
        "aiObservability.experiments.detail.clientScoresDistribution",
        { count: clientSummaries.length },
        clientSummaries.length,
      ),
      icon: "fact-check" as IconName,
      dataTest: "ai-experiment-detail-scoring",
    });
  }
  // Row table score columns come from pinned Scorers, so client scores surface here.
  for (const summary of clientSummaries) {
    const id = `${summary.scoreConfigId}-${summary.clientScorerKey}`;
    cards.push({
      key: `client-score:${id}`,
      label: scoreColumnLabel(
        {
          name: summary.scoreConfigName || summary.clientScorerKey,
          clientScorerKey: summary.clientScorerKey,
        },
        t,
      ),
      value: experimentScoreSummaryValue(summary.value),
      footer: t(
        "aiObservability.experiments.detail.clientScoreFooter",
        { count: summary.sampleCount, key: summary.clientScorerKey },
        summary.sampleCount,
      ),
      icon: "fact-check" as IconName,
      dataTest: `ai-experiment-detail-client-score-${id}`,
    });
  }
  return cards;
});

/** One side of the breakdown. A zero on an incomplete run is not a price. */
function formatCost(cost: number | null | undefined, incomplete?: boolean): string {
  return cost === null || cost === undefined || (incomplete && cost === 0)
    ? "—"
    : `$${formatLlmCost(cost)}`;
}

function isMetricCardActionable(card: MetricCard) {
  return card.key === "dispersion" && isMultiTrial.value;
}

function toggleDispersionSort() {
  sortByDispersion.value = !sortByDispersion.value;
}

function toggleHighDispersionFilter() {
  highDispersionOnly.value = !highDispersionOnly.value;
}

function handleMetricCardClick(card: MetricCard) {
  if (isMetricCardActionable(card)) toggleHighDispersionFilter();
}

const columns = computed<OTableColumnDef[]>(() => [
  {
    id: "slotStatus",
    header: t("aiObservability.experiments.detail.slotStatus"),
    accessorKey: "status",
    sortable: true,
    size: COL.status,
    meta: { align: "left" as const },
  },
  {
    id: "input",
    header: t("aiObservability.experiments.detail.columns.input"),
    accessorKey: "input",
    sortable: false,
    size: COL.name,
    minSize: 160,
    meta: { align: "left" as const, flex: true, isName: true, cellOverflowTooltip: false },
  },
  ...(isMultiTrial.value
    ? [
        {
          id: "trialCount",
          hideable: true,
          header: t("aiObservability.experiments.detail.columns.trials"),
          accessorKey: "trialCount",
          sortable: true,
          size: 120,
          meta: { align: "left" as const },
        },
      ]
    : [
        {
          id: "output",
          hideable: true,
          header: t("aiObservability.experiments.detail.columns.output"),
          accessorKey: "output",
          sortable: false,
          size: 320,
          meta: { align: "left" as const, cellOverflowTooltip: false },
        },
      ]),
  ...scorerIds.value.map((id) => ({
    id: `score:${id}`,
    header: raw(scorerNames.value[id] ?? id),
    accessorKey: `score:${id}`,
    sortable: true,
    hideable: true,
    size: 140,
    meta: { align: "left" as const },
  })),
  ...(isMultiTrial.value
    ? [
        {
          id: "dispersion",
          hideable: true,
          header: t("aiObservability.experiments.detail.columns.dispersion"),
          accessorKey: "dispersion",
          sortable: true,
          size: 130,
          meta: { align: "left" as const },
        },
      ]
    : []),
  // The cause on every failed row, so filtering to Task Failed shows why
  // without opening each drawer. Absent when nothing failed.
  ...(hasRowErrors.value
    ? [
        {
          id: "errorMessage",
          hideable: true,
          header: t("aiObservability.experiments.detail.columns.error"),
          accessorKey: "errorMessage",
          sortable: true,
          size: 240,
          meta: { align: "left" as const, cellOverflowTooltip: false },
        },
      ]
    : []),
  {
    id: "latency",
    hideable: true,
    header: isMultiTrial.value
      ? t("aiObservability.experiments.detail.columns.p50Latency")
      : t("aiObservability.experiments.detail.columns.latency"),
    accessorKey: "latency",
    sortable: true,
    size: 120,
    meta: { align: "left" as const },
  },
]);

function resultRowOptions(page: number, pageSize: number) {
  const sort: ExperimentResultRowSort = sortByDispersion.value ? "dispersion_desc" : "dataset";
  return {
    page,
    pageSize,
    sort,
    highDispersionOnly: highDispersionOnly.value,
  };
}

async function fetchAllResultRows(signal: AbortSignal) {
  const rows: ExperimentResultRow[] = [];
  const pageSize = pageSizes.rows;
  let page = 1;
  let hasMore = true;
  while (hasMore) {
    signal.throwIfAborted();
    const next = await llmExperimentsService.listRows(
      orgId.value,
      experimentId.value,
      resultRowOptions(page, pageSize),
      signal,
    );
    rows.push(...next.rows);
    hasMore = next.pagination.hasMore;
    page += 1;
  }
  return rows;
}

/** Repeats a refused read once with small pages, and keeps them until another run opens. */
async function withSupportedPages<T>(
  signal: AbortSignal,
  read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const asked = pageSizes;
  const attempt = new AbortController();
  const stop = () => attempt.abort();
  signal.addEventListener("abort", stop);
  try {
    return await read(attempt.signal);
  } catch (error: any) {
    // One request failed; the others of this attempt may still be running.
    stop();
    const refused =
      error?.response?.status === 400 &&
      /^Invalid Experiment (row|result) pagination/.test(error.response.data?.message ?? "");
    if (!refused || asked === SMALL_PAGES || signal.aborted) throw error;
    pageSizes = SMALL_PAGES;
    return withSupportedPages(signal, read);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

function showLoadError(error: any) {
  toast({
    variant: "error",
    message:
      raw(error?.response?.data?.message) || t("aiObservability.experiments.detail.loadError"),
  });
}

// Bumped by every read and by Cancel, so a slower earlier read never overwrites a newer one.
let refreshRun = 0;
let rowsRun = 0;
const lastRunAt = ref<number | null>(null);
let refreshRead: AbortController | null = null;
let rowsRead: AbortController | null = null;

async function readRows(quiet: boolean) {
  if (!orgId.value || !experimentId.value) return;
  const mine = ++rowsRun;
  rowsRead?.abort();
  const controller = new AbortController();
  rowsRead = controller;
  if (!quiet) rowsLoading.value = true;
  try {
    const rows = await withSupportedPages(controller.signal, fetchAllResultRows);
    if (mine === rowsRun) resultRows.value = rows;
  } catch (error: any) {
    if (mine === rowsRun) showLoadError(error);
  } finally {
    if (mine === rowsRun) rowsLoading.value = false;
  }
}

const refreshRows = () => readRows(false);

/** Rows are read next to the run, so those of a run that ended meanwhile can be older than its end.
 *  A kept sort or filter can then miss a row without any row looking unfinished. */
function rowsMayPredateEnd(next: ExperimentDetail, rows: ExperimentResultRow[], quiet: boolean) {
  if (isLiveExperiment(next.experiment)) return false;
  if (detail.value && isLiveExperiment(detail.value.experiment)) return true;
  if (!detail.value && (sortByDispersion.value || highDispersionOnly.value)) return true;
  return !quiet && rows.some((row) => ["pending", "running", "scoring"].includes(row.status));
}

// `refresh` only re-reads this page; the list's run status comes from the mutations' scope drop.
const cancelWrite = useMutation(() => cancelExperimentMutation(orgId.value));
const retryWrite = useMutation(() => retryExperimentMutation(orgId.value));
const retrySlotWrite = useMutation(() => retryExperimentSlotMutation(orgId.value));
const cloneWrite = useMutation(() => cloneExperimentMutation(orgId.value));

useShortcuts([
  {
    id: "aiExperimentResultsRefresh",
    handler: () => {
      if (!isInputFocused()) refresh();
    },
  },
]);

// `quiet` is the live poll's read: it shows no loading, never interrupts the user's own read, and a failure waits for the next poll.
// "skipped" means another read is under way or replaced this one.
async function refresh(quiet = false): Promise<"landed" | "skipped" | "failed" | "refused"> {
  if (left || !orgId.value || !experimentId.value) return "skipped";
  // The read in flight schedules the next poll when it settles.
  if (quiet && refreshRead) return "skipped";
  if (quiet && rowsLoading.value) {
    scheduleLivePoll();
    return "skipped";
  }
  const mine = ++refreshRun;
  const rowsMine = ++rowsRun;
  refreshRead?.abort();
  rowsRead?.abort();
  const controller = new AbortController();
  refreshRead = controller;
  if (!quiet) {
    loading.value = true;
    rowsLoading.value = true;
  }
  try {
    const [nextDetail, rows] = await withSupportedPages(controller.signal, (signal) =>
      Promise.all([
        llmExperimentsService.get(
          orgId.value,
          experimentId.value,
          { resultPage: 1, resultPageSize: pageSizes.slots },
          signal,
        ),
        fetchAllResultRows(signal),
      ]),
    );
    if (mine !== refreshRun) return "skipped";
    const readRowsAgain = rowsMayPredateEnd(nextDetail, rows, quiet);
    detail.value = nextDetail;
    // A sort or filter changed during a poll reads its own rows.
    if (rowsMine === rowsRun) resultRows.value = rows;
    lastRunAt.value = Date.now();
    // Once only: a cancelled run keeps unfinished rows for good.
    if (readRowsAgain) await readRows(quiet);
    return mine === refreshRun ? "landed" : "skipped";
  } catch (error: any) {
    if (mine !== refreshRun) return "skipped";
    if (!quiet) showLoadError(error);
    scheduleLivePoll();
    return isDefinitive(error) ? "refused" : "failed";
  } finally {
    if (mine === refreshRun) refreshRead = null;
    if (mine === refreshRun && !quiet) {
      loading.value = false;
      // A sort or filter chosen meanwhile may still be reading its rows.
      if (rowsMine === rowsRun) rowsLoading.value = false;
    }
  }
}

// Keeps the run and rows on screen; a live run goes on polling.
function cancelReads() {
  refreshRun++;
  rowsRun++;
  refreshRead?.abort();
  rowsRead?.abort();
  refreshRead = rowsRead = null;
  loading.value = false;
  rowsLoading.value = false;
  scheduleLivePoll();
}

const { schedule: scheduleLivePoll } = useExperimentLivePoll(
  () => (detail.value ? [detail.value.experiment] : []),
  () => refresh(true),
);
watch(detail, () => scheduleLivePoll());

async function openRow(row: { rowId: string }) {
  if (await loadRowDetail(row.rowId)) rowDrawerOpen.value = true;
}

// Resolves to whether the row is on screen: false after an error or once the user asked for another.
async function loadRowDetail(rowId: string): Promise<boolean> {
  rowDetailRead?.abort();
  rowDetailRun += 1;
  const read = new AbortController();
  rowDetailRead = read;
  try {
    const rowDetail = await llmExperimentsService.getRow(
      orgId.value,
      experimentId.value,
      rowId,
      read.signal,
    );
    if (read.signal.aborted) return false;
    selectedRowDetail.value = rowDetail;
    return true;
  } catch (error: any) {
    if (read.signal.aborted) return false;
    toast({
      variant: "error",
      message:
        raw(error?.response?.data?.message) || t("aiObservability.experiments.detail.loadError"),
    });
    return false;
  } finally {
    if (rowDetailRead === read) rowDetailRead = null;
  }
}

function openTrace(execution: ExperimentExecution) {
  const resolve = (location: RouteLocationRaw) => router.resolve(location);
  if (detail.value?.experiment.task.type === "sdk") {
    void openLocatedExperimentTrace(orgId.value, execution, resolve, globalThis.open);
    return;
  }
  openExperimentTrace(orgId.value, execution, resolve, globalThis.open);
}

async function retryRowSlot(slot: ExperimentResultSlot) {
  if (slot.taskStatus !== "error") return;
  retryingRow.value = true;
  const [org, experiment] = [orgId.value, experimentId.value];
  try {
    const queued = await retrySlotWrite.mutateAsync({
      experimentId: experimentId.value,
      rowId: slot.rowId,
      trialIndex: slot.trialIndex,
      idempotencyKey: globalThis.crypto.randomUUID(),
    });
    // The page can close or move to another run while the request is out; polling then would never end.
    const stillHere = !left && org === orgId.value && experiment === experimentId.value;
    if (stillHere && selectedRowDetail.value?.rowId === slot.rowId) {
      selectedRowDetail.value = {
        ...selectedRowDetail.value,
        trials: selectedRowDetail.value.trials.map((trial) =>
          trial.trialIndex === slot.trialIndex
            ? {
                ...trial,
                status: "pending",
                taskStatus: "queued",
                execution: queued,
                scores: [],
              }
            : trial,
        ),
      };
    }
    if (stillHere) {
      startSlotRetryPolling(slot.rowId, slot.trialIndex);
    }
    toast({ variant: "success", message: t("aiObservability.experiments.retrySuccess") });
  } catch (error: any) {
    toast({
      variant: "error",
      message: raw(error?.response?.data?.message) || t("aiObservability.experiments.retryError"),
    });
  } finally {
    retryingRow.value = false;
  }
}

function pauseSlotRetryPolling() {
  slotRetryPollGeneration += 1;
  slotRetryRead?.abort();
  if (slotRetryPollTimer !== null) globalThis.clearTimeout(slotRetryPollTimer);
  slotRetryPollTimer = null;
}

function stopRowReads() {
  pauseSlotRetryPolling();
  retriedTrials.clear();
  slotRetryActive.value = false;
  rowDetailRead?.abort();
}

function startSlotRetryPolling(rowId: string, trialIndex: number) {
  pauseSlotRetryPolling();
  retriedTrials.set(rowId, (retriedTrials.get(rowId) ?? new Set()).add(trialIndex));
  slotRetryActive.value = true;
  slotRetryPollDelay = SLOT_RETRY_POLL_MS;
  scheduleSlotRetryPoll();
}

function scheduleSlotRetryPoll() {
  if (document.hidden) return;
  const generation = slotRetryPollGeneration;
  slotRetryPollTimer = globalThis.setTimeout(() => {
    slotRetryPollTimer = null;
    void pollSlotRetries(generation);
  }, slotRetryPollDelay);
}

function onVisibilityChange() {
  if (!retriedTrials.size) return;
  pauseSlotRetryPolling();
  if (!document.hidden) void pollSlotRetries(slotRetryPollGeneration);
}

/** A refusal that asking again cannot change, such as a deleted run or a lost permission. */
function isDefinitive(error: any) {
  const status = error?.response?.status;
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** Other trials of the row can stay pending for good, such as those a stopped run never started. */
function isRetryPending(rowDetail: ExperimentRowDetail) {
  const retried = retriedTrials.get(rowDetail.rowId);
  return rowDetail.trials.some(
    (trial) =>
      retried?.has(trial.trialIndex) &&
      (["queued", "pending", "in_progress"].includes(trial.taskStatus) ||
        trial.scores.some((score) => ["pending", "in_progress"].includes(score.status))),
  );
}

async function pollSlotRetries(generation: number) {
  const read = new AbortController();
  slotRetryRead = read;
  const userRun = rowDetailRun;
  const userReading = rowDetailRead !== null;
  const rowIds = [...retriedTrials.keys()];
  const answers = await Promise.allSettled(
    rowIds.map((rowId) =>
      llmExperimentsService.getRow(orgId.value, experimentId.value, rowId, read.signal),
    ),
  );
  if (generation !== slotRetryPollGeneration) return;

  // The user's own row read wins the drawer; these rows are read again on the next poll.
  const superseded = userReading || userRun !== rowDetailRun;
  let failed = false;
  const settled: string[] = [];
  answers.forEach((answer, index) => {
    if (answer.status === "rejected") {
      if (isDefinitive(answer.reason)) retriedTrials.delete(rowIds[index]);
      else failed = true;
      return;
    }
    if (superseded) return;
    if (selectedRowDetail.value?.rowId === rowIds[index]) selectedRowDetail.value = answer.value;
    if (!isRetryPending(answer.value)) settled.push(rowIds[index]);
  });

  // Starts once the rows' states are known, so the table cannot keep rows older than a settled one.
  // It shares the live poll's read, so neither one overwrites the other's newer rows.
  const runRead = await refresh(true);
  if (generation !== slotRetryPollGeneration) return;

  if (runRead === "landed") settled.forEach((rowId) => retriedTrials.delete(rowId));
  if (runRead === "refused") retriedTrials.clear();
  if (retriedTrials.size) {
    slotRetryPollDelay =
      failed || runRead === "failed"
        ? Math.min(slotRetryPollDelay * 2, SLOT_RETRY_POLL_MAX_MS)
        : SLOT_RETRY_POLL_MS;
    scheduleSlotRetryPoll();
  } else {
    slotRetryActive.value = false;
    // The retry settled after the mutation expired the list, so a list read meanwhile still shows it running.
    void queryClient.invalidateQueries({ queryKey: experimentKeys.all(orgId.value) });
  }
}

function openScoreTrace(target: { traceId: string; timestamp: number }) {
  openExperimentTrace(orgId.value, target, (location) => router.resolve(location), globalThis.open);
}

async function cancelExperiment() {
  await runAction(() => cancelWrite.mutateAsync(experimentId.value), {
    success: t("aiObservability.experiments.cancelSuccess"),
    error: t("aiObservability.experiments.cancelError"),
  });
}

async function retryExperiment() {
  await runAction(() => retryWrite.mutateAsync(experimentId.value), {
    success: t("aiObservability.experiments.retrySuccess"),
    error: t("aiObservability.experiments.retryError"),
  });
}

/** This run is the candidate; the picker supplies the baseline it is measured against. */
function openComparison(baselineId: string) {
  const experimentId = detail.value?.experiment.id;
  if (!experimentId) return;
  void router.push(aiExperimentCompareRoute(orgId.value, baselineId, experimentId));
}

// Opens the create form seeded from this run rather than starting a copy
// outright: a clone costs a full execution, and it is normally made in order to
// change something first.
async function cloneExperiment() {
  const task = detail.value?.experiment.task;
  if (task && canCloneInForm(task)) {
    void router.push(aiExperimentCreateRoute(orgId.value, { cloneOf: experimentId.value }));
    return;
  }
  acting.value = true;
  try {
    const clone = await cloneWrite.mutateAsync({ experimentId: experimentId.value });
    toast({ variant: "success", message: t("aiObservability.experiments.cloneSuccess") });
    void router.push(aiExperimentDetailRoute(orgId.value, clone.id));
  } catch (error: any) {
    toast({
      variant: "error",
      message: raw(error?.response?.data?.message) || t("aiObservability.experiments.cloneError"),
    });
  } finally {
    acting.value = false;
  }
}

async function runAction(
  action: () => Promise<unknown>,
  messages: { success: I18nText; error: I18nText },
) {
  acting.value = true;
  try {
    await action();
    toast({ variant: "success", message: messages.success });
    await refresh();
  } catch (error: any) {
    toast({
      variant: "error",
      message: raw(error?.response?.data?.message) || messages.error,
    });
  } finally {
    acting.value = false;
  }
}

function openRun() {
  stopRowReads();
  rowDrawerOpen.value = false;
  selectedRowDetail.value = null;
  detail.value = null;
  resultRows.value = [];
  // Only the previous run may have been too big for large pages.
  pageSizes = LARGE_PAGES;
  // Without an organization `refresh` reads nothing, so it would leave the previous read running.
  cancelReads();
  void refresh();
}

watch([orgId, experimentId], openRun, { immediate: true });
watch([sortByDispersion, highDispersionOnly], refreshRows);
watch(orgId, loadScoreConfigs, { immediate: true });
onMounted(() => document.addEventListener("visibilitychange", onVisibilityChange));
onUnmounted(() => {
  left = true;
  document.removeEventListener("visibilitychange", onVisibilityChange);
  stopRowReads();
  cancelReads();
});
</script>
