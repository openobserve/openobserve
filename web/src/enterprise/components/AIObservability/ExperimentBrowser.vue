<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <section class="space-y-4" data-test="ai-experiment-browser">
    <div v-if="!compact" class="flex flex-wrap items-center gap-2">
      <!-- Filters share one wrapping cluster whose search absorbs the slack, so the selects never strand on a row of their own. -->
      <div class="flex min-w-0 flex-1 basis-96 flex-wrap items-center gap-2 max-md:basis-full">
        <div class="w-44 shrink-0 max-md:min-w-35 max-md:flex-1">
          <OSelect
            v-model="datasetFilter"
            :aria-label="t('aiObservability.experiments.datasetFilter')"
            :placeholder="t('aiObservability.experiments.datasetFilterPlaceholder')"
            :options="datasetOptions"
            clearable
            data-test="ai-experiment-dataset-filter"
          />
        </div>
        <div class="w-44 shrink-0 max-md:min-w-35 max-md:flex-1">
          <OSelect
            :model-value="groupBy"
            :label="t('experimentsAtScale.groupBy')"
            label-position="inside"
            :options="groupByOptions"
            data-test="ai-experiment-group-by"
            @update:model-value="(value: unknown) => (groupBy = parseGroupBy(value))"
          />
        </div>
        <div class="w-44 shrink-0 max-md:min-w-35 max-md:flex-1">
          <OSelect
            :model-value="groupSort"
            :label="t('experimentsAtScale.sort')"
            label-position="inside"
            :options="sortOptions"
            data-test="ai-experiment-sort"
            @update:model-value="(value: unknown) => (groupSort = parseGroupSort(value))"
          />
        </div>
        <OInput
          v-model="nameSearch"
          class="min-w-40 flex-1 basis-48 max-md:basis-full"
          clearable
          :aria-label="t('aiObservability.experiments.nameSearch')"
          :placeholder="t('aiObservability.experiments.nameSearchPlaceholder')"
          data-test="ai-experiment-name-search"
        >
          <template #icon-left><OIcon name="search" size="sm" /></template>
        </OInput>
      </div>
      <!-- The counter is ALWAYS rendered and always the same length, so it
           teaches the two-experiment rule up front without the layout moving as
           the selection changes. The tooltip carries the rarer reasons. -->
      <div class="ms-auto flex items-center gap-2">
        <span
          class="text-text-secondary text-xs whitespace-nowrap"
          data-test="ai-experiment-selection-count"
        >
          {{ t("aiObservability.experiments.selectionCount", { count: selectedIds.length }) }}
        </span>
        <OTooltip :content="comparisonReason" :disabled="comparison.eligible">
          <OButton
            size="sm"
            variant="outline"
            icon-left="compare-arrows"
            :disabled="!comparison.eligible"
            :aria-description="comparisonReason"
            data-test="ai-experiment-compare"
            @click="openComparison"
          >
            {{ t("common.compare") }}
          </OButton>
        </OTooltip>
        <AiRefreshControls
          data-test="ai-experiment"
          :shortcut-id="shortcutId"
          :is-loading="loading"
          :cancellable="cancellable"
          :last-run-at="lastUpdatedAt"
          @refresh="requestRefresh"
          @cancel="$emit('cancel')"
        />
      </div>
    </div>

    <section
      v-if="loading && !datasetRows.length"
      class="border-border-default rounded-default overflow-hidden border"
      data-test="ai-experiment-group-loading"
    >
      <header class="px-table-edge flex items-center gap-2 py-2">
        <OSkeleton type="text" class="h-4 w-40" />
      </header>
      <OTable
        :data="[]"
        :columns="buildColumns([])"
        loading
        row-key="id"
        :show-global-filter="false"
        :fill-height="false"
        :frame="false"
        pagination="none"
        :default-columns="false"
        width="100%"
        class="w-full"
      />
    </section>

    <OEmptyState
      v-else-if="!groups.length"
      size="hero"
      illustration="no-results"
      data-test="ai-experiments-empty-filtered"
      :title="t('aiObservability.experiments.emptyFiltered')"
    />

    <section
      v-for="group in datasetRows"
      :key="group.id"
      class="border-border-default rounded-default overflow-hidden border"
      :data-test="`ai-experiment-group-${group.datasetId}`"
    >
      <header class="px-table-edge flex items-center gap-2 py-2">
        <OButton
          size="icon"
          variant="ghost"
          :icon-left="isGroupExpanded(group.id) ? 'expand-more' : 'chevron-right'"
          :aria-label="t('aiObservability.experiments.toggleGroup')"
          :data-test="`ai-experiment-group-toggle-${group.datasetId}`"
          @click="toggleGroup(group.id)"
        />
        <span class="text-text-heading text-sm font-medium">{{ raw(group.name) }}</span>
        <span class="text-text-secondary text-xs">
          {{
            t(
              "aiObservability.experiments.groupCount",
              { count: group.experimentCount },
              group.experimentCount,
            )
          }}
        </span>
        <div class="ms-auto flex items-center gap-2">
          <OButton
            v-if="!compact"
            size="sm"
            variant="outline"
            :data-test="`ai-experiment-group-add-${group.datasetId}`"
            @click="$emit('new', group.datasetId)"
          >
            {{ t("aiObservability.experiments.addToDataset") }}
          </OButton>
          <OButton
            v-if="compact"
            size="sm"
            variant="outline"
            @click="$emit('open-filtered', group.datasetId)"
          >
            {{ t("aiObservability.experiments.viewAll") }}
          </OButton>
        </div>
      </header>

      <ExperimentTrendChart
        v-if="!compact && group.baseline && isGroupExpanded(group.id)"
        :runs="group.rows"
        :baseline="group.baseline"
        :policies="policies"
        :shared-cases="sharedCases"
      />

      <!-- Five rows then scroll, so one dataset with many runs can't push other groups off the page. -->
      <OTable
        v-if="isGroupExpanded(group.id)"
        :data="group.rows"
        :columns="buildColumns(group.children, Boolean(group.baseline))"
        :loading="loading"
        max-height="calc(2.25rem + 5 * var(--table-row-height-normal, 2.75rem))"
        row-key="id"
        :show-global-filter="false"
        :fill-height="false"
        :frame="false"
        pagination="none"
        sorting="client"
        :default-columns="false"
        :enable-column-resize="true"
        :persist-columns="true"
        table-id="ai-experiments-rows"
        :selection="compact ? 'none' : 'multiple'"
        :show-select-all="false"
        :selected-ids="selectedIds"
        :is-row-selectable="canSelectRow"
        tree
        tree-column-id="name"
        :get-children="(row: LlmExperiment) => earlierRuns.get(row.id)"
        :row-section="
          groupBy === 'none' ? undefined : (row: LlmExperiment) => ciGroupKey(row, groupBy)
        "
        :section-order="group.sections.map((section) => section.key)"
        width="100%"
        class="w-full"
        :data-test="`ai-experiment-table-${group.datasetId}`"
        @update:selected-ids="(ids: string[]) => onSelectionChange(ids, group.children)"
        @row-click="(experiment: any) => $emit('select', experiment.id)"
        @update:expanded-ids="(ids: string[]) => (openFolds[group.id] = ids)"
        @vue:unmounted="openFolds[group.id] = []"
      >
        <template #group-header="{ sectionKey }">
          <div
            v-for="section in group.sections.filter(({ key }) => key === sectionKey)"
            :key="section.key"
            class="flex items-center gap-2 px-2 py-1 text-xs"
            :data-test="`ai-experiment-ci-group-${section.key}`"
          >
            <span class="text-text-heading font-medium">{{ ciGroupLabel(section) }}</span>
            <span class="text-text-secondary">{{ ciGroupDetail(section) }}</span>
            <OTag v-if="section.regressed" size="sm" variant="error-soft">
              {{ t("experimentsAtScale.regressedCount", { count: section.regressed }) }}
            </OTag>
            <OTag v-if="section.improved" size="sm" variant="success-soft">
              {{ t("experimentsAtScale.improvedCount", { count: section.improved }) }}
            </OTag>
          </div>
        </template>

        <template #cell-name="{ row: experiment }">
          <div
            class="flex min-w-0 items-center gap-2"
            :data-test="`ai-experiment-row-${experiment.id}`"
          >
            <OTruncatedText class="text-text-heading font-medium">{{
              experiment.name
            }}</OTruncatedText>
            <OTag v-if="isBaseline(experiment)" size="sm" variant="blue-soft">
              {{ t("aiObservability.experiments.baseline") }}
            </OTag>
            <OTag
              v-if="earlierRuns.has(experiment.id)"
              size="sm"
              variant="default-soft"
              :data-test="`ai-experiment-fold-${experiment.id}`"
            >
              {{ t("experimentsAtScale.foldCount", { count: foldTally(experiment).settled }) }}
              <OTooltip :content="foldTooltip(experiment)" />
            </OTag>
          </div>
        </template>

        <template #cell-vsBaseline="{ row }">
          <div
            v-if="outcomeOf(row)"
            class="flex min-w-0 flex-col"
            :data-test="`ai-experiment-outcome-${row.id}`"
          >
            <div class="flex min-w-0 items-center gap-2">
              <OTag size="sm" :variant="OUTCOME_BADGES[outcomeOf(row)!.outcome]">
                {{ t(`experimentsAtScale.outcome.${outcomeOf(row)!.outcome}`) }}
              </OTag>
              <OTruncatedText
                v-if="outcomeOf(row)!.outcome !== 'unchanged'"
                class="text-text-secondary text-xs"
              >
                {{
                  t(
                    outcomeOf(row)!.headline.relative
                      ? "experimentsAtScale.headlineRelative"
                      : "experimentsAtScale.headline",
                    {
                      score: scoreColumnLabel(outcomeOf(row)!.headline, t),
                      delta: signedPoints(outcomeOf(row)!.headline.delta),
                    },
                  )
                }}
              </OTruncatedText>
            </div>
            <span
              v-if="outcomeOf(row)!.cases"
              class="text-text-secondary text-xs"
              :data-test="`ai-experiment-cases-${row.id}`"
            >
              {{ sharedCasesLabel(outcomeOf(row)!.cases!) }}
              <OTooltip :content="t('experimentsAtScale.sharedCasesTooltip')" />
            </span>
          </div>
          <span v-else class="text-text-secondary">{{ raw("—") }}</span>
        </template>

        <template
          v-for="column in groupScoreColumns(group.children)"
          :key="column.key"
          #[`cell-score:${column.key}`]="{ row }"
        >
          <div class="flex min-w-0 flex-col">
            <div class="flex min-w-0 items-center gap-1.5">
              <OTruncatedText class="tabular-nums">{{
                raw(scoreCell(row, column.key))
              }}</OTruncatedText>
              <OTag
                v-if="deltaOf(row, column.key)"
                size="sm"
                :variant="OUTCOME_BADGES[deltaOf(row, column.key)!.outcome]"
                :data-test="`ai-experiment-delta-${row.id}-${column.key}`"
              >
                {{ raw(signedDelta(deltaOf(row, column.key)!)) }}
                <OTooltip
                  :content="
                    t(
                      deltaOf(row, column.key)!.relative
                        ? 'experimentsAtScale.deltaTooltipRelative'
                        : 'experimentsAtScale.deltaTooltip',
                      {
                        delta: signedPoints(deltaOf(row, column.key)!.delta),
                        threshold: COMPARISON_THRESHOLD * 100,
                      },
                    )
                  "
                />
              </OTag>
            </div>
            <span
              v-if="foldSpread(row, column.key)"
              class="text-text-secondary text-xs"
              :data-test="`ai-experiment-spread-${row.id}-${column.key}`"
            >
              {{ t("experimentsAtScale.spread", foldSpread(row, column.key)!) }}
            </span>
            <span
              v-if="scoreErrors(row, column.key)"
              class="text-status-error-text text-xs"
              :data-test="`ai-experiment-score-errors-${row.id}-${column.key}`"
            >
              {{
                t(
                  "experimentsAtScale.scoreErrors",
                  { count: scoreErrors(row, column.key) },
                  scoreErrors(row, column.key),
                )
              }}
              <OTooltip :content="t('experimentsAtScale.scoreErrorsTooltip')" />
            </span>
          </div>
        </template>

        <template #cell-status="{ row }">
          <!-- Notes sit under the chip: beside it, a 200 px column truncated them. -->
          <div class="flex min-w-0 flex-col" :data-test="`ai-experiment-status-${row.id}`">
            <div v-if="row.status === 'running'" class="flex min-w-0 items-center gap-2">
              <OProgressBar
                size="sm"
                class="min-w-0 flex-1"
                :value="progressFraction(row)"
                :data-test="`ai-experiment-progress-${row.id}`"
              />
              <span class="text-text-secondary shrink-0 text-xs tabular-nums">
                {{ progressLabel(row) }}
              </span>
            </div>
            <template v-else>
              <div class="flex min-w-0 items-center gap-2">
                <OTag
                  size="sm"
                  :variant="statusVariant(row.status, 'eval').variant"
                  :data-test="`ai-experiment-status-chip-${row.id}`"
                >
                  {{ experimentStatusLabel(row.status, t) }}
                </OTag>
                <OTruncatedText
                  v-if="visibleStatusReason(row)"
                  class="text-text-secondary text-xs"
                  :data-test="`ai-experiment-status-reason-${row.id}`"
                >
                  {{ raw(visibleStatusReason(row)) }}
                </OTruncatedText>
              </div>
              <span
                v-if="taskFailures(row)"
                class="text-status-error-text text-xs"
                :data-test="`ai-experiment-task-failures-${row.id}`"
              >
                {{
                  t(
                    "experimentsAtScale.tasksFailed",
                    { count: taskFailures(row), total: row.taskOutcomes?.total ?? 0 },
                    taskFailures(row),
                  )
                }}
              </span>
              <span
                v-if="newerIncompleteRuns.get(row.id)"
                class="text-text-secondary text-xs"
                :data-test="`ai-experiment-newer-rerun-${row.id}`"
              >
                {{
                  t("experimentsAtScale.newerRerun", {
                    status: experimentStatusLabel(newerIncompleteRuns.get(row.id)!.status, t),
                  })
                }}
                <OTooltip :content="t('experimentsAtScale.newerRerunTooltip')" />
              </span>
            </template>
          </div>
        </template>

        <template #cell-cost="{ row }">
          <span class="text-text-secondary">{{ costLabel(row) }}</span>
        </template>

        <template #cell-createdAt="{ row }">
          <OTimeCell
            :value="row.createdAt"
            unit="ms"
            mode="relative"
            :relative-cutoff-days="Infinity"
            :timezone="store.state.timezone"
          />
        </template>

        <template #cell-actions="{ row }">
          <!-- No gap: icon-sm buttons are square hit targets that already carry
               their own whitespace, the same as the Alerts row actions. -->
          <div class="flex items-center">
            <!-- One tooltip: the reason when blocked, the action otherwise, so two never stack. -->
            <OTooltip
              :content="
                !canSetBaseline(row)
                  ? baselineBlockedReason(row)
                  : isBaseline(row)
                    ? t('aiObservability.experiments.clearBaseline')
                    : t('aiObservability.experiments.setBaseline')
              "
            >
              <OButton
                size="icon-sm"
                variant="ghost"
                :icon-left="isBaseline(row) ? 'keep' : 'keep-outline'"
                :aria-label="
                  isBaseline(row)
                    ? t('aiObservability.experiments.clearBaseline')
                    : t('aiObservability.experiments.setBaseline')
                "
                :disabled="baselineChangingId === row.id || !canSetBaseline(row)"
                class="max-md:hidden"
                :data-test="`ai-experiment-baseline-${row.id}`"
                @click.stop="toggleBaseline(row)"
              />
            </OTooltip>
            <!-- A clone draft is keyed by its source run, so its dot sits on the action that reopens it. -->
            <OButton
              size="icon-sm"
              variant="ghost"
              icon-left="content-copy"
              :disabled="cloningId === row.id"
              :aria-label="draftActionLabel(row.id, t('aiObservability.experiments.clone'))"
              class="max-md:hidden"
              :data-test="`ai-experiment-clone-${row.id}`"
              @click.stop="cloneExperiment(row)"
            >
              <OTooltip
                side="bottom"
                :content="draftActionLabel(row.id, t('aiObservability.experiments.clone'))"
              />
              <EditorDraftDot
                v-if="experimentDrafts.ids.has(row.id)"
                corner
                :tooltip="false"
                :data-test="`ai-experiment-${row.id}-clone-draft-dot`"
              />
            </OButton>
            <ODropdown side="bottom" align="end">
              <template #trigger>
                <OButton
                  :aria-label="draftActionLabel(row.id, t('common.moreActions'))"
                  icon-left="more-vert"
                  variant="ghost"
                  size="icon-xs-sq"
                  class="md:hidden"
                  data-test="ai-experiment-actions-menu-btn"
                  @click.stop
                >
                  <EditorDraftDot
                    v-if="experimentDrafts.ids.has(row.id)"
                    corner
                    :saved-at="experimentDrafts.savedAt(row.id)"
                    :data-test="`ai-experiment-${row.id}-actions-menu-draft-dot`"
                  />
                </OButton>
              </template>
              <ODropdownItem
                :icon-left="isBaseline(row) ? 'keep' : 'keep-outline'"
                class="md:hidden"
                :disabled="baselineChangingId === row.id || !canSetBaseline(row)"
                :data-test="`ai-experiment-baseline-${row.id}-menu`"
                @select="toggleBaseline(row)"
              >
                <span>{{
                  isBaseline(row)
                    ? t("aiObservability.experiments.clearBaseline")
                    : t("aiObservability.experiments.setBaseline")
                }}</span>
              </ODropdownItem>
              <ODropdownItem
                icon-left="content-copy"
                class="md:hidden"
                :disabled="cloningId === row.id"
                :data-test="`ai-experiment-clone-${row.id}-menu`"
                @select="cloneExperiment(row)"
              >
                <span>{{ t("aiObservability.experiments.clone") }}</span>
                <EditorDraftDot
                  v-if="experimentDrafts.ids.has(row.id)"
                  :saved-at="experimentDrafts.savedAt(row.id)"
                  :data-test="`ai-experiment-${row.id}-clone-menu-draft-dot`"
                />
              </ODropdownItem>
            </ODropdown>
          </div>
        </template>
      </OTable>
    </section>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useStore } from "vuex";
import { useRoute, useRouter } from "vue-router";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import AiRefreshControls from "./AiRefreshControls.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OInput from "@/lib/forms/Input/OInput.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import { statusVariant } from "@/lib/core/Table/cells/statusVariant";
import { experimentStatusLabel } from "@/enterprise/views/AIObservability/experimentStatus";
import { type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import type { LlmDataset } from "@/services/llm-datasets.service";
import {
  cloneExperimentMutation,
  experimentCompareQuery,
} from "@/services/llm-experiments.queries";
import { useMutation } from "@tanstack/vue-query";
import llmExperimentsService, { type LlmExperiment } from "@/services/llm-experiments.service";
import {
  comparisonEligibility,
  experimentCostText,
  experimentEvidence,
  groupExperiments,
  scoreColumnLabel,
  type ComparisonIneligibilityReason,
} from "@/enterprise/views/AIObservability/experimentDiscovery";
import {
  aiExperimentCompareRoute,
  aiExperimentCreateRoute,
  aiExperimentDetailRoute,
} from "@/enterprise/views/AIObservability/experimentRoutes";
import { canCloneInForm } from "./ExperimentForm.schema";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import { useDraftLabel } from "@/components/common/drafts/useDraftLabel";
import { useEditorDraftIds } from "@/composables/useEditorDraft";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import ExperimentTrendChart from "./ExperimentTrendChart.vue";
import { experimentScoreSummaryValue } from "@/enterprise/views/AIObservability/experimentResults";
import {
  COMPARISON_THRESHOLD,
  ciGroupKey,
  ciGroups,
  compareToBaseline,
  foldReruns,
  isSettled,
  parseGroupBy,
  parseGroupSort,
  sameCases,
  scorePolicies,
  scoreSpread,
  sharedCaseComparison,
  signedDelta,
  signedPoints,
  sortByRegressions,
  tallyRuns,
  type BaselineOutcome,
  type CiGroup,
  type ExperimentGroupBy,
  type ExperimentGroupSort,
  type RunComparison,
  type RunFold,
  type RunTally,
  type ScoreColumn,
  type ScorePolicy,
  type SharedCaseComparison,
} from "@/enterprise/views/AIObservability/experimentScale";
import { scoreConfigsQuery } from "@/services/online-evals.service.queries";
import { queryClient } from "@/composables/query/queryClient";

const props = withDefaults(
  defineProps<{
    orgId: string;
    experiments: LlmExperiment[];
    datasets: LlmDataset[];
    fixedDatasetId?: string;
    compact?: boolean;
    syncUrl?: boolean;
    /** Spins the refresh icon while the page re-fetches. */
    loading?: boolean;
    lastUpdatedAt?: number | null;
    /** The parent handles `cancel`: while loading, Refresh becomes Cancel. */
    cancellable?: boolean;
    /** The host page binds the key; the browser only shows it in the tooltip. */
    shortcutId?: string;
    /** Bumped by the host's Refresh key, which reloads the page without the button. */
    refreshCount?: number;
  }>(),
  {
    fixedDatasetId: "",
    compact: false,
    syncUrl: false,
    loading: false,
    lastUpdatedAt: null,
    cancellable: false,
    shortcutId: undefined,
    refreshCount: 0,
  },
);

const emit = defineEmits<{
  select: [experimentId: string];
  new: [datasetId: string];
  "open-filtered": [datasetId: string];
  refresh: [];
  cancel: [];
  /** The full row refetch a `refresh` triggers is overkill for a single flag
   *  flip, so the parent patches its own list in place from this instead. */
  "baseline-changed": [experiment: LlmExperiment, previousBaselineId: string | null];
}>();

const { t } = useI18nTyped();
const store = useStore();
const experimentDrafts = useEditorDraftIds("experiment");

const draftLabel = useDraftLabel();

// A clone draft is keyed by its source run, so the actions that reopen it say so, dated, in their own name.
function draftActionLabel(id: string, label: I18nText): I18nText {
  return experimentDrafts.ids.has(id) ? draftLabel(label, experimentDrafts.savedAt(id)) : label;
}
const route = useRoute();
const router = useRouter();
const initialDataset =
  props.fixedDatasetId || (props.syncUrl ? String(route.query.dataset ?? "") : "");
const datasetFilter = ref(initialDataset);
const cloningId = ref("");
const nameSearch = ref(props.syncUrl ? String(route.query.experiment ?? "") : "");
const baselineChangingId = ref("");
const selectedIds = ref<string[]>([]);
const collapsedGroups = ref<string[]>([]);
const groupBy = ref<ExperimentGroupBy>(parseGroupBy(props.syncUrl ? route.query.group : ""));
const groupSort = ref<ExperimentGroupSort>(parseGroupSort(props.syncUrl ? route.query.sort : ""));
const groupByOptions = (["pr", "branch", "commit", "none"] as const).map((value) => ({
  value,
  label: t(`experimentsAtScale.groupByOption.${value}`),
}));
const sortOptions = (["recent", "regressions"] as const).map((value) => ({
  value,
  label: t(`experimentsAtScale.sortOption.${value}`),
}));

const OUTCOME_BADGES: Record<BaselineOutcome, BadgeVariant> = {
  regressed: "error-soft",
  improved: "success-soft",
  unchanged: "default-soft",
};

// Without Score Config health policies nothing can vote, so the list shows values but no deltas.
const policies = ref(new Map<string, ScorePolicy>());
watch(
  () => props.orgId,
  async (orgId) => {
    if (!orgId) return;
    try {
      policies.value = scorePolicies(await queryClient.fetchQuery(scoreConfigsQuery(orgId)));
    } catch {
      policies.value = new Map();
    }
  },
  { immediate: true },
);

function isGroupRow(row: TreeRow): row is DatasetRow {
  return (row as DatasetRow).isGroup === true;
}

// Scorers of one dataset often share a namespace ("ai_review_…"); repeating it hides the part that differs.
function sharedNamePrefix(names: string[]): string {
  if (names.length < 2) return "";
  let prefix = names[0];
  for (const name of names) {
    while (prefix && !name.startsWith(prefix)) prefix = prefix.slice(0, -1);
  }
  const cut = Math.max(prefix.lastIndexOf("_"), prefix.lastIndexOf("."), prefix.lastIndexOf("-"));
  return cut > 0 ? prefix.slice(0, cut + 1) : "";
}

function buildColumns(experiments: LlmExperiment[], hasBaseline = true): OTableColumnDef[] {
  const groupColumns = groupScoreColumns(experiments);
  const prefix = sharedNamePrefix(groupColumns.map((column) => column.name));
  const scoreColumns: OTableColumnDef[] = groupColumns.map((column) => {
    // The full name and client-score note live in the header tooltip; the header keeps what differs.
    const header = scoreColumnLabel(
      { name: column.name.slice(prefix.length), clientScorerKey: column.clientScorerKey },
      t,
    );
    return {
      id: `score:${column.key}`,
      header,
      accessorFn: (row: TreeRow) => (isGroupRow(row) ? undefined : scoreSortValue(row, column.key)),
      sortable: true,
      sortUndefined: "last" as const,
      hideable: true,
      // Header text plus the sort icon decides the width, so the short name reads in full.
      size: Math.min(180, Math.max(90, header.length * 6.4 + 46)),
      minSize: 80,
      meta: {
        align: "left" as const,
        headerTooltip:
          column.clientScorerKey === null
            ? raw(column.name)
            : raw(
                `${scoreColumnLabel(column, t)} — ${t("experimentsAtScale.clientScoreTooltip", {
                  key: column.clientScorerKey,
                })}`,
              ),
      },
    };
  });

  const vsBaselineColumn: OTableColumnDef = {
    // Sorts on the worst score move, so ascending puts regressions on top.
    id: "vsBaseline",
    header: t("experimentsAtScale.vsBaseline"),
    accessorFn: (row: LlmExperiment) => outcomeOf(row)?.worst.delta,
    sortable: true,
    sortUndefined: "last" as const,
    size: 120,
    meta: { align: "left" as const },
  };

  return [
    {
      id: "name",
      header: t("aiObservability.experiments.columns.name"),
      accessorKey: "name",
      sortable: true,
      size: 126,
      minSize: 100,
      meta: { align: "left" as const, isName: true },
    },
    {
      id: "status",
      header: t("aiObservability.experiments.columns.status"),
      accessorKey: "status",
      sortable: true,
      size: 134,
      meta: { align: "left" as const },
    },
    // Without a baseline every row reads "—", so the column only costs width.
    ...(hasBaseline ? [vsBaselineColumn] : []),
    ...scoreColumns,
    {
      id: "cost",
      header: t("aiObservability.experiments.columns.cost"),
      hideable: true,
      sortable: false,
      size: 80,
      meta: { align: "left" as const },
    },
    {
      id: "createdAt",
      header: t("aiObservability.experiments.columns.created"),
      accessorKey: "createdAt",
      sortable: true,
      size: 104,
      meta: { align: "left" as const },
    },
    // Invisible filler — absorbs the leftover width so every real column
    // (Name included) keeps its exact declared size regardless of how many
    // scorer columns THIS dataset group happens to add. Without a flex column
    // here, OTable falls back to plain `table-fixed; width:100%`, which
    // proportionally stretches every declared width to fill the container —
    // exactly what made Name a different width in each group's table.
    {
      id: "fill",
      header: raw(""),
      sortable: false,
      hideable: false,
      size: 0,
      minSize: 0,
      meta: { flex: true },
    },
    {
      id: "actions",
      header: t("aiObservability.experiments.columns.actions"),
      sortable: false,
      isAction: true,
      size: 72,
      meta: { align: "left" as const },
    },
  ];
}

const datasetOptions = computed(() =>
  props.datasets.map((dataset) => ({ label: raw(dataset.name), value: dataset.id })),
);
const datasetNames = computed(
  () => new Map(props.datasets.map((dataset) => [dataset.id, raw(dataset.name)])),
);
// Datasets are parent rows and their experiments are children, so one table
// gives the whole list shared sorting, column sizing and persistence.
type DatasetRow = {
  id: string;
  isGroup: true;
  name: string;
  datasetId: string;
  experimentCount: number;
  children: LlmExperiment[];
  baseline: LlmExperiment | null;
  folds: RunFold[];
  /** The table's rows: each fold's latest run, in the chosen sort. */
  rows: LlmExperiment[];
  /** CI-metadata sections, in display order; empty under "None". */
  sections: CiGroup[];
};
// The optional false discriminant lets the template narrow a row to an
// experiment with `v-if="!row.isGroup"`.
type ExperimentRow = LlmExperiment & { isGroup?: false };
type TreeRow = DatasetRow | ExperimentRow;

// Groups are open unless explicitly collapsed, so a new dataset never hides.
function isGroupExpanded(groupId: string) {
  return !collapsedGroups.value.includes(groupId);
}

function toggleGroup(groupId: string) {
  collapsedGroups.value = isGroupExpanded(groupId)
    ? [...collapsedGroups.value, groupId]
    : collapsedGroups.value.filter((id) => id !== groupId);
}

// From the unfiltered list: a name search that hides the baseline must not drop every verdict against it.
const baselines = computed(
  () => new Map(props.experiments.filter(isBaseline).map((row) => [row.datasetId, row])),
);
const comparisons = computed(() => {
  const result = new Map<string, RunComparison | null>();
  for (const group of groups.value) {
    const baseline = baselines.value.get(group.datasetId) ?? null;
    for (const run of group.experiments) {
      result.set(
        run.id,
        compareToBaseline(run, baseline, policies.value, sharedCases.value.get(run.id)),
      );
    }
  }
  return result;
});
const datasetRows = computed<DatasetRow[]>(() =>
  foldedGroups.value.map((group) => {
    const unsorted = group.folds;
    const sorted =
      groupSort.value === "regressions" ? sortByRegressions(unsorted, comparisons.value) : unsorted;
    const sections = ciGroups(sorted, groupBy.value, groupSort.value, comparisons.value);
    // Row numbers follow data order, so sort the data as the sections show it; else rows read "02, 03, 04, 01".
    const sectionIndex = new Map(sections.map((section, index) => [section.key, index]));
    const folds = sections.length
      ? [...sorted].sort(
          (left, right) =>
            (sectionIndex.get(ciGroupKey(left.latest, groupBy.value) ?? "") ?? 0) -
            (sectionIndex.get(ciGroupKey(right.latest, groupBy.value) ?? "") ?? 0),
        )
      : sorted;
    return {
      id: group.id,
      isGroup: true as const,
      name: group.datasetName,
      datasetId: group.datasetId,
      experimentCount: group.experiments.length,
      children: group.experiments,
      baseline: baselines.value.get(group.datasetId) ?? null,
      folds,
      rows: folds.map((fold) => fold.latest),
      sections,
    };
  }),
);
// A folded row's other re-runs, by the row's run id: its tree children.
const earlierRuns = computed(
  () =>
    new Map(
      datasetRows.value.flatMap((group) =>
        group.folds
          .filter((fold) => fold.earlier.length)
          .map((fold) => [fold.latest.id, fold.earlier] as const),
      ),
    ),
);
// A newer re-run that did not complete, by the row's run id: the row says so.
const newerIncompleteRuns = computed(
  () =>
    new Map(
      datasetRows.value.flatMap((group) =>
        group.folds.flatMap((fold) =>
          fold.newerIncomplete ? [[fold.latest.id, fold.newerIncomplete] as const] : [],
        ),
      ),
    ),
);

function outcomeOf(run: LlmExperiment) {
  return comparisons.value.get(run.id) ?? null;
}

function deltaOf(run: LlmExperiment, scoreKey: string) {
  return outcomeOf(run)?.deltas.get(scoreKey) ?? null;
}

function sharedCasesLabel(cases: NonNullable<RunComparison["cases"]>) {
  return cases.excluded
    ? t(
        "experimentsAtScale.sharedCasesExcluded",
        { count: cases.shared, excluded: cases.excluded },
        cases.shared,
      )
    : t("experimentsAtScale.sharedCases", { count: cases.shared }, cases.shared);
}

const INCOMPLETE_KINDS = ["cancelled", "failed", "inProgress"] as const;

function incompleteText(tally: RunTally): I18nText | null {
  const rest = INCOMPLETE_KINDS.filter((kind) => tally.incomplete[kind]).map((kind) =>
    t(`experimentsAtScale.incomplete.${kind}`, { count: tally.incomplete[kind] }),
  );
  return rest.length ? raw(rest.join(", ")) : null;
}

function foldTally(run: LlmExperiment) {
  return tallyRuns([run, ...(earlierRuns.value.get(run.id) ?? [])]);
}

// The badge stays "× 4" so the name keeps its width; the tooltip names the uncounted re-runs.
function foldTooltip(run: LlmExperiment) {
  const tally = foldTally(run);
  const counted = t("experimentsAtScale.foldTooltip", { count: tally.settled }, tally.settled);
  const incomplete = incompleteText(tally);
  return incomplete
    ? t("experimentsAtScale.foldTooltipIncomplete", { counted, incomplete })
    : counted;
}

function foldSpread(run: LlmExperiment, scoreKey: string) {
  const earlier = earlierRuns.value.get(run.id);
  return earlier ? scoreSpread([run, ...earlier], scoreKey) : null;
}

// Rows a Scorer failed on: the value covers the other rows, and the score casts no verdict.
function scoreErrors(run: LlmExperiment, scoreKey: string) {
  return evidence(run).scores.find((entry) => entry.key === scoreKey)?.errorCount ?? 0;
}

function taskFailures(run: LlmExperiment) {
  return run.taskOutcomes?.failed ?? 0;
}

function ciGroupLabel(section: CiGroup) {
  if (section.kind === "pr") return t("experimentsAtScale.prGroup", { pr: section.value });
  if (section.kind === "commit") return raw(section.value?.slice(0, 7));
  if (section.kind === "branch") return raw(section.value);
  return t(`experimentsAtScale.noGroup.${groupBy.value}`);
}

// "12 runs · all on commit 303cfc8" says the group is re-runs of one change.
function ciGroupDetail(section: CiGroup) {
  const { settled, incomplete } = section.runs;
  const total = settled + incomplete.cancelled + incomplete.failed + incomplete.inProgress;
  const settledRuns = t("experimentsAtScale.groupRuns", { count: settled }, settled);
  const rest = incompleteText(section.runs);
  const runs = rest
    ? t("experimentsAtScale.withIncomplete", { runs: settledRuns, incomplete: rest })
    : settledRuns;
  if (section.commit && section.kind !== "commit" && total > 1) {
    return t("experimentsAtScale.groupCommit", { runs, commit: section.commit.slice(0, 7) });
  }
  if (section.branch && section.kind === "pr") {
    return t("experimentsAtScale.groupBranch", { runs, branch: section.branch });
  }
  return runs;
}
const groups = computed(() =>
  groupExperiments(
    props.experiments,
    datasetNames.value,
    props.fixedDatasetId || datasetFilter.value,
    nameSearch.value,
  ),
);
// Folded apart from the sort: the Compare requests follow the folds, and the sort follows their answers.
const foldedGroups = computed(() =>
  groups.value.map((group) => ({
    ...group,
    id: `dataset:${group.datasetId}`,
    folds: foldReruns(group.experiments),
  })),
);

// A group's table mounts with every fold closed, so the opened ones are forgotten when it leaves the page.
const openFolds = ref<Record<string, string[]>>({});

// Runs on other cases than their baseline need Compare, which pairs cases; same-case runs cost no extra request.
// Only runs on screen ask: an open group's fold heads, and a fold's earlier re-runs once it is opened.
const sharedCasePairs = computed(() =>
  foldedGroups.value.flatMap((group) => {
    const baseline = baselines.value.get(group.datasetId);
    if (baseline?.status !== "completed" || !isGroupExpanded(group.id)) return [];
    const open = openFolds.value[group.id] ?? [];
    return group.folds
      .flatMap((fold) =>
        open.includes(fold.latest.id) ? [fold.latest, ...fold.earlier] : [fold.latest],
      )
      .filter((run) => run.id !== baseline.id && isSettled(run) && !sameCases(run, baseline))
      .map((run) => ({ baselineId: baseline.id, candidateId: run.id }));
  }),
);
// A live poll or a keystroke rebuilds the rows without changing which pairs to ask for.
const sharedCasePairsKey = computed(() =>
  sharedCasePairs.value
    .map(({ baselineId, candidateId }) => `${baselineId}:${candidateId}`)
    .join("|"),
);
// Refresh re-asks for the pairs already held; the cache answers the ones the page did not invalidate.
const refreshes = ref(0);
function requestRefresh() {
  refreshes.value += 1;
  emit("refresh");
}
const sharedCases = ref(new Map<string, SharedCaseComparison>());
watch(
  [() => props.orgId, sharedCasePairsKey, refreshes, () => props.refreshCount],
  async ([orgId], _, onCleanup) => {
    let stale = false;
    onCleanup(() => (stale = true));
    const loaded = await Promise.all(
      sharedCasePairs.value.map(async ({ baselineId, candidateId }) => {
        try {
          const comparison = await queryClient.fetchQuery(
            experimentCompareQuery(orgId, baselineId, candidateId),
          );
          return [[candidateId, sharedCaseComparison(comparison)] as const];
        } catch {
          // The run keeps no verdict ("—"), the same as a run with nothing to compare.
          return [];
        }
      }),
    );
    if (!stale) sharedCases.value = new Map(loaded.flat());
  },
  { immediate: true },
);
const selectedExperiments = computed(() =>
  props.experiments.filter(({ id }) => selectedIds.value.includes(id)),
);
const comparison = computed(() => comparisonEligibility(selectedExperiments.value));
/** Why Compare is disabled. Always available, so the tooltip can explain it. */
const comparisonReason = computed(() => {
  const reason = comparison.value.reason;
  return reason ? translateComparisonReason(reason) : raw("");
});

watch(
  () => [
    route.query.dataset,
    route.query.experiment,
    route.query.baseline,
    route.query.candidate,
    route.query.group,
    route.query.sort,
  ],
  ([dataset, experiment, baseline, candidate, group, sort]) => {
    if (!props.syncUrl) return;
    const nextDataset = String(dataset ?? "");
    const nextSearch = String(experiment ?? "");
    if (datasetFilter.value !== nextDataset) datasetFilter.value = nextDataset;
    if (nameSearch.value !== nextSearch) nameSearch.value = nextSearch;
    groupBy.value = parseGroupBy(group);
    groupSort.value = parseGroupSort(sort);
    const routeSelection = [baseline, candidate]
      .map((id) => String(id ?? ""))
      .filter((id) => props.experiments.some((row) => row.id === id));
    if (routeSelection.join(":") !== selectedIds.value.join(":")) {
      selectedIds.value = routeSelection;
    }
  },
  { immediate: true },
);

// Defaults stay out of the URL, so a plain list keeps a plain link.
watch([datasetFilter, nameSearch, groupBy, groupSort], () => {
  if (!props.syncUrl) return;
  const query = { ...route.query };
  if (datasetFilter.value) query.dataset = datasetFilter.value;
  else delete query.dataset;
  if (nameSearch.value.trim()) query.experiment = nameSearch.value.trim();
  else delete query.experiment;
  if (groupBy.value !== "none") query.group = groupBy.value;
  else delete query.group;
  if (groupSort.value !== "recent") query.sort = groupSort.value;
  else delete query.sort;
  const currentDataset = String(route.query.dataset ?? "");
  const currentSearch = String(route.query.experiment ?? "");
  if (
    currentDataset !== datasetFilter.value ||
    currentSearch !== nameSearch.value.trim() ||
    (route.query.group ?? "none") !== groupBy.value ||
    (route.query.sort ?? "recent") !== groupSort.value
  ) {
    router.replace({ query });
  }
});

function evidence(experiment: LlmExperiment) {
  return experimentEvidence(experiment);
}

function progress(experiment: LlmExperiment) {
  const task = experiment.executionProgress;
  if (task?.total) return { done: task.completed, total: task.total };
  const value = evidence(experiment);
  return { done: value.completedSlots, total: value.totalSlots };
}

function progressFraction(experiment: LlmExperiment) {
  const { done, total } = progress(experiment);
  return total ? done / total : 0;
}

function progressLabel(experiment: LlmExperiment) {
  const { done, total } = progress(experiment);
  return total
    ? t("aiObservability.experiments.progress", { done, total })
    : experimentStatusLabel(experiment.status, t);
}

// executionStatusReason describes the execution lifecycle only. Do not place
// it beside a derived scoring state, where it would explain the wrong phase.
function visibleStatusReason(experiment: LlmExperiment) {
  return experiment.status === experiment.executionStatus ||
    experiment.status === "execution_failed"
    ? experiment.executionStatusReason
    : null;
}

// Keyed so a client dimension never shares a column with a Scorer of the same Score Config.
function groupScoreColumns(experiments: LlmExperiment[]): ScoreColumn[] {
  const columns = new Map<string, ScoreColumn>();
  for (const experiment of experiments) {
    for (const { key, name, clientScorerKey } of evidence(experiment).scores) {
      if (!columns.has(key)) columns.set(key, { key, name, clientScorerKey });
    }
  }
  return [...columns.values()];
}

const MILLIONS = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 2,
});
const WHOLE = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const TWO_DECIMALS = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const THREE_DECIMALS = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });

// Precision shrinks as magnitude grows: decimals on a six-figure token count are noise.
function formatScoreNumber(value: number): string {
  const magnitude = Math.abs(value);
  if (magnitude >= 1_000_000) return MILLIONS.format(value);
  if (magnitude >= 100) return WHOLE.format(value);
  if (magnitude >= 1) return TWO_DECIMALS.format(value);
  return THREE_DECIMALS.format(value);
}

function scoreSortValue(experiment: LlmExperiment, scoreKey: string): number | string | undefined {
  const score = evidence(experiment).scores.find((entry) => entry.key === scoreKey);
  if (!score) return undefined;
  if (score.kind === "numeric") return score.value;
  if (score.kind === "boolean") return score.sampleCount ? score.trueCount / score.sampleCount : 0;
  return scoreCell(experiment, scoreKey);
}

function scoreCell(experiment: LlmExperiment, scoreKey: string): string {
  const score = evidence(experiment).scores.find((entry) => entry.key === scoreKey);
  if (!score) return "—";
  if (score.kind === "numeric") return formatScoreNumber(score.value);
  if (score.kind === "boolean") {
    const pct = score.sampleCount ? Math.round((score.trueCount / score.sampleCount) * 100) : 0;
    return `${pct}% true`;
  }
  // Every category with its count: the mode alone read "none × 39" over 17 full leaks.
  const aggregate =
    score.clientScorerKey === null
      ? experiment.scoreSummaries?.find(
          (entry) => (entry.scoreConfigName || entry.name) === scoreKey,
        )?.value
      : experiment.clientScoreSummaries?.find(
          (entry) =>
            entry.scoreConfigId === score.scoreConfigId &&
            entry.clientScorerKey === score.clientScorerKey,
        )?.value;
  return experimentScoreSummaryValue(aggregate);
}

function rejectComparison(reason: ComparisonIneligibilityReason) {
  toast({ variant: "warning", message: translateComparisonReason(reason) });
}

function translateComparisonReason(reason: ComparisonIneligibilityReason) {
  return t(`aiObservability.experiments.comparisonReasons.${reason}`);
}

function costLabel(experiment: LlmExperiment) {
  const { cost, costIncomplete } = evidence(experiment);
  return experimentCostText(cost, costIncomplete, t);
}

function isBaseline(experiment: LlmExperiment) {
  return experiment.isBaseline;
}

// Only a run with final results can be a baseline (baseline.rs refuses others); clearing is always safe.
function canSetBaseline(experiment: LlmExperiment) {
  return experiment.isBaseline || (experiment.status === "completed" && !taskFailures(experiment));
}

function baselineBlockedReason(experiment: LlmExperiment) {
  const failed = taskFailures(experiment);
  return experiment.status === "completed" && failed
    ? t("experimentsAtScale.baselineTaskFailures", { count: failed }, failed)
    : t("aiObservability.experiments.baselineRequiresCompleted");
}

// The clone is a new row the list this returns to would otherwise miss.
const cloneExperimentWrite = useMutation(() => cloneExperimentMutation(props.orgId));

// Cloning opens the create form seeded from the source rather than starting a
// run outright: a clone costs a full execution, and the reason for making one is
// almost always to change something first.
async function cloneExperiment(experiment: LlmExperiment) {
  if (canCloneInForm(experiment.task)) {
    void router.push(aiExperimentCreateRoute(props.orgId, { cloneOf: experiment.id }));
    return;
  }
  cloningId.value = experiment.id;
  try {
    const clone = await cloneExperimentWrite.mutateAsync({ experimentId: experiment.id });
    toast({ variant: "success", message: t("aiObservability.experiments.cloneSuccess") });
    void router.push(aiExperimentDetailRoute(props.orgId, clone.id));
  } catch (error: any) {
    toast({
      variant: "error",
      message: raw(error?.response?.data?.message) || t("aiObservability.experiments.cloneError"),
    });
  } finally {
    cloningId.value = "";
  }
}

async function toggleBaseline(experiment: LlmExperiment) {
  baselineChangingId.value = experiment.id;
  // The write's response has no summary fields, so only the flag is updated to avoid blanking the row.
  const flagged = (isBaseline: boolean) => ({ ...experiment, isBaseline });
  try {
    if (experiment.isBaseline) {
      const updated = await llmExperimentsService.clearBaseline(props.orgId, experiment.id);
      emit("baseline-changed", flagged(updated.isBaseline), null);
    } else {
      const { experiment: updated, previousBaselineId } = await llmExperimentsService.setBaseline(
        props.orgId,
        experiment.id,
      );
      emit("baseline-changed", flagged(updated.isBaseline), previousBaselineId);
      // Pinning starts a comparison from the new baseline. Clearing does not
      // touch the selection: dropping the pin is not a statement about what
      // to compare.
      selectedIds.value = [experiment.id];
    }
  } catch (error: any) {
    toast({
      variant: "error",
      message:
        raw(error?.response?.data?.message) || t("aiObservability.experiments.baselineError"),
    });
  } finally {
    baselineChangingId.value = "";
  }
}

function comparisonDisabled(experiment: LlmExperiment) {
  const selected = props.experiments.filter(({ id }) => selectedIds.value.includes(id));
  return Boolean(
    selected.length &&
    !selectedIds.value.includes(experiment.id) &&
    selected[0].datasetId !== experiment.datasetId,
  );
}

const COMPARISON_LIMIT = 2;

function canSelectRow(row: LlmExperiment) {
  // An already-picked row stays selectable so it can be unpicked; everything
  // else is closed once two are chosen, so the cap is visible rather than a
  // checkbox that silently refuses to tick.
  if (selectedIds.value.includes(row.id)) return true;
  if (selectedIds.value.length >= COMPARISON_LIMIT) return false;
  return !comparisonDisabled(row);
}

// OTable hands back the whole next selection; route the one row that changed
// through toggleComparison so the two-item cap and baseline seeding still apply.
function onSelectionChange(next: string[], rows: LlmExperiment[]) {
  // Each dataset renders its own table, so only diff within that table's rows —
  // otherwise one group's emit would look like it deselected another's.
  const scope = rows.map((row) => row.id);
  const inScope = selectedIds.value.filter((id) => scope.includes(id));
  const changedId =
    next.find((id) => !inScope.includes(id)) ?? inScope.find((id) => !next.includes(id));
  const experiment = props.experiments.find(({ id }) => id === changedId);
  if (experiment) toggleComparison(experiment);
}

function toggleComparison(experiment: LlmExperiment) {
  if (selectedIds.value.includes(experiment.id)) {
    selectedIds.value = selectedIds.value.filter((id) => id !== experiment.id);
  } else if (comparisonDisabled(experiment)) {
    rejectComparison("different_dataset");
    return;
  } else if (selectedIds.value.length >= COMPARISON_LIMIT) {
    rejectComparison("select_only_two");
    return;
  } else {
    const baseline = props.experiments.find(
      (row) => row.datasetId === experiment.datasetId && row.isBaseline,
    );
    const baselineCanSeed = baseline && baseline.id !== experiment.id;
    selectedIds.value = baselineCanSeed
      ? [baseline.id, experiment.id]
      : [...selectedIds.value, experiment.id];
  }
}

function openComparison() {
  if (!comparison.value.eligible) return;
  const datasetId = selectedExperiments.value[0].datasetId;
  const configuredBaseline = props.experiments.find(
    (row) => row.datasetId === datasetId && row.isBaseline,
  )?.id;
  const baseline =
    selectedExperiments.value.find(({ id }) => id === configuredBaseline) ??
    selectedExperiments.value[0];
  const candidate = selectedExperiments.value.find(({ id }) => id !== baseline.id);
  if (!candidate) return;
  router.push(aiExperimentCompareRoute(props.orgId, baseline.id, candidate.id));
}
</script>
