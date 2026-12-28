<template>
  <EvalListShell data-test="eval-job" :show-empty="false">
    <template #table>
      <OTable
        v-model:selected-ids="selectedIds"
        selection="multiple"
        data-test="eval-job-list-table"
        :data="numberedRows"
        :columns="columns"
        row-key="id"
        :loading="loading"
        :forbidden="forbidden"
        :global-filter="search"
        :show-global-filter="false"
        :page-size="20"
        :page-size-options="[20, 50, 100, 250, 500]"
        :default-columns="false"
        :enable-column-resize="true"
        :persist-columns="true"
        table-id="eval-job-list"
        width="100%"
        class="h-full w-full"
        :get-row-style="evalJobRowStyle"
        :row-class="evalJobRowClass"
        @row-click="(row: any) => $emit('view', row)"
      >
        <template #toolbar>
          <OStatStrip
            v-if="loading || search || statusCounts.total > 0"
            :items="summaryStats"
            :loading="loading"
            selectable
            :row="false"
            multiple
            :selected-keys="statusFilters"
            default-key="all"
            class="max-md:order-last"
            data-test="eval-job-list-summary"
            @update:selected-keys="statusFilters = $event as EvalJobStatus[]"
          />
          <OSearchInput
            :model-value="search"
            class="min-w-0 flex-1 md:min-w-48"
            :placeholder="t('onlineEvals.job.searchPlaceholder')"
            data-test="eval-job-list-search-input"
            clearable
            @update:model-value="$emit('update:search', $event as string)"
          />
        </template>

        <template #toolbar-trailing>
          <AiRefreshControls
            data-test="eval-job-list"
            :is-loading="refreshing || loading"
            :last-run-at="lastRunAt"
            shortcut-id="evalJobsRefresh"
            @refresh="emit('refresh')"
            @cancel="cancel"
          />
        </template>

        <template v-if="budgetPausedRows.length" #subheader>
          <!-- Keep paused makes the pause the user's, so 00:00 UTC does not resume it. -->
          <div
            v-for="row in budgetPausedRows"
            :key="row.id"
            class="px-page-edge pt-2"
            :data-test="`eval-job-budget-banner-${row.name}`"
          >
            <OBanner variant="warning" icon="pause" inline-actions dense>
              {{ budgetPausedText(row) }}
              <template #actions>
                <OButton
                  variant="outline"
                  size="sm"
                  :loading="pendingStatusId === row.id"
                  :disabled="pendingStatusId !== null && pendingStatusId !== row.id"
                  :data-test="`eval-job-budget-resume-${row.name}`"
                  @click="$emit('activate', row)"
                >
                  {{ t("evalSpend.list.resumeToday") }}
                </OButton>
                <OButton
                  variant="outline"
                  size="sm"
                  :disabled="pendingStatusId !== null"
                  :data-test="`eval-job-budget-keep-paused-${row.name}`"
                  @click="$emit('pause', row)"
                >
                  <OTooltip :content="t('evalSpend.list.keepPausedHint')" />
                  {{ t("evalSpend.list.keepPaused") }}
                </OButton>
                <OButton
                  variant="ghost"
                  size="sm"
                  :data-test="`eval-job-budget-edit-${row.name}`"
                  @click="$emit('edit', row, 'budget')"
                >
                  {{ t("evalSpend.list.editBudget") }}
                </OButton>
              </template>
            </OBanner>
          </div>
        </template>

        <template #empty>
          <div class="flex items-center justify-center py-8">
            <OEmptyState
              v-if="cancelled"
              size="hero"
              preset="page-cancelled"
              data-test="eval-job-cancelled"
              @action="emit('refresh')"
            />
            <OEmptyState
              v-else
              size="hero"
              preset="no-eval-jobs"
              :filtered="hasFilters"
              data-test="eval-job-empty-state"
              @action="onEmptyAction"
            />
          </div>
        </template>

        <template #selection-actions>
          <OButton
            variant="outline-destructive"
            size="sm"
            icon-left="delete"
            data-test="eval-job-bulk-delete-btn"
            :loading="actionLoading"
            @click="handleBulkDelete"
          >
            {{ t("common.delete") }}
          </OButton>
        </template>

        <template #cell-name="{ row }">
          <div class="flex min-w-0 items-center gap-2">
            <OTruncatedText>{{ row.name }}</OTruncatedText>
            <EditorDraftDot
              v-if="jobDrafts.ids.has(String(row.id))"
              :saved-at="jobDrafts.savedAt(String(row.id))"
              class="shrink-0"
              :data-test="`eval-job-list-${row.id}-draft-dot`"
            />
          </div>
        </template>

        <template #cell-status="{ row }">
          <OTag
            type="evalStatus"
            :value="statusOf(row)"
            :label="
              isBudgetPaused(row) ? t('evalSpend.list.pausedBudget') : statusLabel(statusOf(row))
            "
          />
        </template>

        <template #cell-health="{ row }">
          <span v-if="!healthOf(row)" class="text-text-secondary">—</span>
          <span v-else class="inline-flex">
            <OTag type="evalJobHealth" :value="healthOf(row)?.state" :label="healthLabel(row)" />
            <OTooltip>
              <template #content>
                <div v-if="healthDetail(row)">{{ healthDetail(row) }}</div>
                <div v-if="healthCursor(row)">{{ healthCursor(row) }}</div>
                <div v-if="healthSkipped(row)">{{ healthSkipped(row) }}</div>
                <div v-if="healthOf(row)?.recentRuns">{{ healthSummary(row) }}</div>
                <div>{{ healthSince(row) }}</div>
                <div>{{ healthChecked(row) }}</div>
              </template>
            </OTooltip>
          </span>
        </template>

        <template #cell-lastError="{ row }">
          <span v-if="!lastErrorOf(row)" class="text-text-secondary">—</span>
          <span v-else class="inline-flex min-w-0 items-center gap-1.5">
            <span class="truncate">{{ lastErrorKind(row) }}</span>
            <span class="text-text-secondary shrink-0">{{ lastErrorAgo(row) }}</span>
            <OTooltip :content="lastErrorMessage(row)" max-width="30rem" hoverable />
          </span>
        </template>

        <template #cell-spendToday="{ row }">
          <span v-if="spendOf(row) == null" class="text-text-secondary">—</span>
          <span
            v-else-if="spendOf(row) === 'forbidden' || spendOf(row) === 'failed'"
            class="text-text-secondary"
            :data-test="`eval-job-list-${row.name}-spend`"
          >
            {{
              spendOf(row) === "forbidden"
                ? t("evalSpend.list.spendNoAccess")
                : t("evalSpend.list.spendUnknown")
            }}
            <OTooltip
              :content="
                spendOf(row) === 'forbidden'
                  ? t('evalSpend.list.spendNoAccessHint')
                  : t('evalSpend.list.spendUnknownHint')
              "
            />
          </span>
          <span v-else-if="unpricedCalls(row)" class="inline-flex items-center gap-1.5">
            <router-link
              :to="pricingRoute"
              class="font-semibold no-underline hover:underline"
              :class="overBudget(row) ? 'text-status-error-text' : 'text-accent'"
              :data-test="`eval-job-list-${row.name}-spend`"
              @click.stop
            >
              {{
                t(
                  "evalSpend.list.unpriced",
                  { spent: spendText(row), n: unpricedCalls(row) },
                  unpricedCalls(row),
                )
              }}
              <OTooltip :content="t('evalSpend.list.unpricedHint')" />
            </router-link>
            <span
              v-if="budgetLifted(row)"
              class="text-text-secondary"
              :data-test="`eval-job-list-${row.name}-budget-lifted`"
            >
              {{ t("evalSpend.list.liftedUntil") }}
            </span>
          </span>
          <span v-else class="inline-flex items-center gap-1.5">
            <span
              class="tabular-nums"
              :class="{ 'text-status-error-text': overBudget(row) }"
              :data-test="`eval-job-list-${row.name}-spend`"
            >
              {{ spendText(row) }}
            </span>
            <span
              v-if="budgetLifted(row)"
              class="text-text-secondary"
              :data-test="`eval-job-list-${row.name}-budget-lifted`"
            >
              {{ t("evalSpend.list.liftedUntil") }}
            </span>
          </span>
        </template>

        <template #cell-stream="{ row }">
          {{ row.stream }}
        </template>

        <template #cell-targetScope="{ row }">
          <OTag type="fieldTag" :value="targetScopeOf(row)">{{ targetScopeLabel(row) }}</OTag>
        </template>

        <template #cell-scorers="{ row }">
          <span class="tabular-nums">{{ scorerCountText(row) }}</span>
        </template>

        <template #cell-created="{ row }">
          <OTimeCell
            :value="rowCreated(row)"
            unit="ms"
            mode="relative"
            :relative-cutoff-days="Infinity"
            :timezone="store.state.timezone"
          />
        </template>

        <template #cell-actions="{ row }">
          <div class="actions-container flex items-center">
            <OButton
              v-if="canActivate(row.status)"
              :data-test="`eval-job-list-${row.name}-activate-btn`"
              variant="ghost-success"
              size="icon-sm"
              :aria-label="
                isBudgetPaused(row)
                  ? t('evalSpend.list.resumeToday')
                  : t('onlineEvals.actions.activate')
              "
              icon-left="play-arrow"
              :loading="pendingStatusId === row.id"
              :disabled="pendingStatusId !== null && pendingStatusId !== row.id"
              class="max-md:hidden"
              @click.stop="$emit('activate', row)"
            >
              <OTooltip
                side="bottom"
                :content="
                  isBudgetPaused(row)
                    ? t('evalSpend.list.resumeToday')
                    : t('onlineEvals.actions.activate')
                "
              />
            </OButton>
            <OButton
              v-if="canPause(row.status)"
              :data-test="`eval-job-list-${row.name}-pause-btn`"
              variant="ghost-destructive"
              size="icon-sm"
              :aria-label="t('onlineEvals.actions.pause')"
              icon-left="pause"
              :loading="pendingStatusId === row.id"
              :disabled="pendingStatusId !== null && pendingStatusId !== row.id"
              class="max-md:hidden"
              @click.stop="$emit('pause', row)"
            >
              <OTooltip side="bottom" :content="t('onlineEvals.actions.pause')" />
            </OButton>
            <OButton
              :data-test="`eval-job-list-${row.name}-edit-btn`"
              variant="ghost"
              size="icon-sm"
              :aria-label="t('onlineEvals.actions.edit')"
              icon-left="edit"
              class="max-md:hidden"
              @click.stop="$emit('edit', row)"
            >
              <OTooltip side="bottom" :content="t('onlineEvals.actions.edit')" />
            </OButton>
            <OButton
              :data-test="`eval-job-list-${row.name}-delete-btn`"
              variant="ghost-destructive"
              size="icon-sm"
              :aria-label="t('onlineEvals.actions.delete')"
              icon-left="delete"
              class="max-md:hidden"
              @click.stop="$emit('delete', row)"
            >
              <OTooltip side="bottom" :content="t('onlineEvals.actions.delete')" />
            </OButton>
            <ODropdown side="bottom" align="end">
              <template #trigger>
                <OButton
                  :aria-label="t('common.moreActions')"
                  icon-left="more-vert"
                  variant="ghost"
                  size="icon-xs-sq"
                  class="md:hidden"
                  data-test="eval-job-list-row-more-actions"
                  @click.stop
                />
              </template>
              <ODropdownItem
                v-if="canActivate(row.status)"
                icon-left="play-arrow"
                class="md:hidden"
                :disabled="pendingStatusId !== null && pendingStatusId !== row.id"
                :data-test="`eval-job-list-${row.name}-activate-btn-menu`"
                @select="$emit('activate', row)"
              >
                <span>{{ t("onlineEvals.actions.activate") }}</span>
              </ODropdownItem>
              <ODropdownItem
                v-if="canPause(row.status)"
                icon-left="pause"
                variant="destructive"
                class="md:hidden"
                :disabled="pendingStatusId !== null && pendingStatusId !== row.id"
                :data-test="`eval-job-list-${row.name}-pause-btn-menu`"
                @select="$emit('pause', row)"
              >
                <span>{{ t("onlineEvals.actions.pause") }}</span>
              </ODropdownItem>
              <ODropdownItem
                icon-left="edit"
                class="md:hidden"
                :data-test="`eval-job-list-${row.name}-edit-btn-menu`"
                @select="$emit('edit', row)"
              >
                <span>{{ t("onlineEvals.actions.edit") }}</span>
              </ODropdownItem>
              <ODropdownItem
                icon-left="delete"
                variant="destructive"
                class="md:hidden"
                :data-test="`eval-job-list-${row.name}-delete-btn-menu`"
                @select="$emit('delete', row)"
              >
                <span>{{ t("onlineEvals.actions.delete") }}</span>
              </ODropdownItem>
            </ODropdown>
          </div>
        </template>
      </OTable>
    </template>
  </EvalListShell>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useStore } from "vuex";
import { useI18nTyped, raw, type I18nKey, type I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import AiRefreshControls from "@/enterprise/components/AIObservability/AiRefreshControls.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import OTable from "@/lib/core/Table/OTable.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import { COL } from "@/lib/core/Table/OTable.types";
import type {
  EvalJob,
  EvalJobHealth,
  EvalJobHealthState,
  EvalJobLastError,
  EvalJobStatus,
} from "@/services/online-evals.service";
import { statusOf, targetScopeOf, valueOf } from "./utils/evalEntity";
import { errorKindLabel, relativeTime } from "./utils/evalFormat";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import type { ForbiddenState } from "@/utils/featureGate";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import EvalListShell from "./EvalListShell.vue";
import { useNumberedRows } from "./composables/useNumberedRows";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import { useEditorDraftIds } from "@/composables/useEditorDraft";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { useLLMStreamQuery } from "@/plugins/traces/composables/useLLMStreamQuery";
import { pricingGapsRoute } from "@/plugins/traces/llmDataTrust.utils";
import {
  budgetPauseFacts,
  evaluatorFields,
  formatUsd,
  isBudgetLifted,
  isBudgetPaused,
  loadSpendToday,
  type JobSpend,
} from "./utils/evalSpend";
import type { SpendError } from "@/utils/alerts/aiBudgets";
import { matchesAnyKey } from "@/utils/filterKeys";

const props = defineProps<{
  rows: EvalJob[];
  search: string;
  loading?: boolean;
  /** A Cancel cut the first load short, so the empty list is not "none yet". */
  cancelled?: boolean;
  forbidden?: ForbiddenState;
  /** A bulk action (e.g. delete-selected) is in flight — shows the table overlay. */
  actionLoading?: boolean;
  /** ID of the job whose activate/pause request is currently in flight. */
  pendingStatusId?: string | null;
  /** Epoch-ms of the last list read, for the refresh button's age label. */
  lastRunAt?: number | null;
  /** A reload is in flight — spins the refresh button and blocks a second click. */
  refreshing?: boolean;
}>();

const emit = defineEmits<{
  (e: "update:search", value: string): void;
  (e: "create"): void;
  /** `section` scrolls the form to it: the banner's Edit budget opens at the budget. */
  (e: "edit", row: EvalJob, section?: "budget"): void;
  (e: "view", row: EvalJob): void;
  (e: "delete", row: EvalJob): void;
  (e: "activate", row: EvalJob): void;
  (e: "pause", row: EvalJob): void;
  (e: "delete-bulk", ids: string[]): void;
  (e: "refresh"): void;
  (e: "cancel"): void;
}>();

function canActivate(status: EvalJobStatus): boolean {
  return status === "draft" || status === "paused";
}

function canPause(status: EvalJobStatus): boolean {
  return status === "active";
}

const { t } = useI18nTyped();
const jobDrafts = useEditorDraftIds("eval_job");
const statusFilters = ref<EvalJobStatus[]>([]);
const selectedIds = ref<string[]>([]);

function handleBulkDelete() {
  const ids = [...selectedIds.value];
  if (ids.length === 0) return;
  emit("delete-bulk", ids);
}

// After the list reloads (e.g. following a bulk delete), drop any selected ids
// whose rows no longer exist so the bulk-action button count stays accurate.
// Pruning (rather than clearing on emit) keeps the selection intact if the user
// cancels the confirm dialog.
watch(
  () => props.rows,
  (rows) => {
    const valid = new Set(rows.map((r) => r.id));
    const pruned = selectedIds.value.filter((id) => valid.has(id));
    if (pruned.length !== selectedIds.value.length) selectedIds.value = pruned;
  },
);

const columns = computed(() =>
  [
    {
      id: "#",
      header: raw("#"),
      accessorKey: "#",
      sortable: false,
      size: 36,
      meta: { align: "left" },
    },
    {
      id: "name",
      header: t("onlineEvals.job.columns.name"),
      accessorKey: "name",
      sortable: true,
      size: COL.name,
      minSize: 100,
      // `flex` (not `autoWidth`): fills leftover width on load AND stays
      // resizable — matches Dashboards/AlertList; `autoWidth` has no resize grip.
      meta: { align: "left", flex: true },
    },
    {
      id: "status",
      header: t("onlineEvals.job.columns.status"),
      accessorFn: (row: EvalJob) => statusOf(row),
      sortable: true,
      // Wide enough for "Paused · budget".
      size: 120,
      meta: { align: "left" },
    },
    {
      id: "health",
      header: t("onlineEvals.job.columns.health"),
      // Sorts worst-first when descending: scheduler error > waiting > degraded > catching up
      // > healthy > idle.
      accessorFn: (row: EvalJob) => HEALTH_SEVERITY[healthOf(row)?.state ?? "none"],
      sortable: true,
      size: 140,
      meta: { align: "left" },
    },
    {
      id: "spendToday",
      header: t("evalSpend.list.spendToday"),
      accessorFn: (row: EvalJob) => {
        const spend = spendOf(row);
        return spend && typeof spend !== "string" ? spend.usd : -1;
      },
      sortable: true,
      size: 112,
      meta: { align: "left" },
    },
    {
      id: "lastError",
      header: t("onlineEvals.job.columns.lastError"),
      accessorFn: (row: EvalJob) => healthOf(row)?.lastError?.at ?? 0,
      sortable: true,
      size: 140,
      minSize: 100,
      meta: { align: "left", flex: true },
    },
    {
      id: "stream",
      header: t("onlineEvals.job.columns.stream"),
      accessorKey: "stream",
      sortable: true,
      size: 150,
      minSize: 92,
      meta: { align: "left", flex: true },
    },
    {
      id: "targetScope",
      header: t("onlineEvals.job.columns.targetScope"),
      accessorFn: (row: EvalJob) => targetScopeOf(row),
      sortable: true,
      size: 76,
      meta: { align: "left" },
    },
    {
      id: "scorers",
      header: t("onlineEvals.job.columns.scorers"),
      accessorFn: (row: EvalJob) => (row.scorers || []).length,
      sortable: true,
      size: 80,
      meta: { align: "right" },
    },
    {
      id: "created",
      header: t("onlineEvals.job.columns.created"),
      accessorFn: (row: EvalJob) => rowCreated(row),
      sortable: true,
      size: 88,
      meta: { align: "left" },
    },
    {
      id: "actions",
      header: t("onlineEvals.job.columns.actions"),
      sortable: false,
      isAction: true,
      size: 104,
      // Three buttons are always visible: (activate XOR pause) + edit + delete.
      // actionCount drives the computed column width and the loading skeleton;
      // it must match the real button count or the actions crowd together.
      meta: { align: "center", cellClass: "actions-column", actionCount: 3 },
    },
  ].map((c: any) => ({
    ...c,
    // Every column except the row index, the name (row identity) and the
    // actions column is offered in OTable's "Manage columns" chooser.
    hideable: c.id !== "#" && c.id !== "name" && !c.isAction,
  })),
);

const filteredRows = computed(() =>
  props.rows.filter((row) =>
    matchesAnyKey(statusFilters.value, row, (r, key) => statusOf(r) === key),
  ),
);

const numberedRows = useNumberedRows(filteredRows);

// Summary strip — colour-coded status counts that double as quick filters
// (syncs with the status dropdown via `statusFilters`).
const statusCounts = computed(() => {
  const rows = props.rows || [];
  let active = 0;
  let paused = 0;
  let draft = 0;
  for (const r of rows) {
    const s = statusOf(r);
    if (s === "active") active += 1;
    else if (s === "paused") paused += 1;
    else if (s === "draft") draft += 1;
  }
  return { active, paused, draft, total: rows.length };
});
// "archived" has no tile: nothing in the UI archives a job, so it would always read zero.
const summaryStats = computed<StatItem[]>(() => {
  const c = statusCounts.value;
  const share = c.total > 0 ? c.total : undefined;
  return [
    {
      key: "paused",
      label: t("onlineEvals.jobStatus.paused"),
      value: c.paused,
      icon: "pause",
      tone: "warning",
      max: share,
      dataTest: "eval-job-summary-paused",
    },
    {
      key: "active",
      label: t("onlineEvals.jobStatus.active"),
      value: c.active,
      icon: "play-arrow",
      tone: "success",
      max: share,
      dataTest: "eval-job-summary-active",
    },
    {
      key: "draft",
      label: t("onlineEvals.jobStatus.draft"),
      value: c.draft,
      icon: "draft",
      tone: "neutral",
      max: share,
      dataTest: "eval-job-summary-draft",
    },
    {
      key: "all",
      label: t("onlineEvals.summaryAll"),
      value: c.total,
      icon: "format-list-bulleted",
      tone: "primary",
      dataTest: "eval-job-summary-all",
    },
  ];
});

const ATTENTION_STATES: ReadonlySet<EvalJobHealthState> = new Set<EvalJobHealthState>([
  "degraded",
  "waiting_for_credentials",
  "scheduler_error",
]);

// Health drives the rail only for active jobs; it never changes the persisted status.
function needsAttention(row: EvalJob): boolean {
  const health = healthOf(row)?.state;
  return statusOf(row) === "active" && !!health && ATTENTION_STATES.has(health);
}

function evalJobRowStyle(row: EvalJob): Record<string, string> {
  const s = statusOf(row);
  const color = needsAttention(row)
    ? "var(--color-orange-500)"
    : s === "active"
      ? "var(--color-success-500)"
      : s === "paused"
        ? "var(--color-warning-500)"
        : "var(--color-grey-400)";
  return { boxShadow: `var(--shadow-rail-geom) ${color}` };
}

// Light exception wash (matches the Alerts list) — jobs needing attention get a
// warm wash, paused a muted grey; healthy/active/draft/archived stay clean so
// attention goes to what's off, not the norm.
function evalJobRowClass(row: EvalJob): string {
  if (needsAttention(row)) return "!bg-status-warning-bg";
  if (statusOf(row) === "paused") return "!bg-surface-panel";
  return "";
}

// Whether the user has narrowed the list with the search box or the status
// dropdown. Drives OEmptyState's `:filtered` so the body switches between
// the first-run preset ("Create your first eval job") and the auto
// "No evaluation jobs match these filters" + Clear-filters card.
const hasFilters = computed(() => !!props.search?.trim() || statusFilters.value.length > 0);

// Wire OEmptyState's action ids back into the existing emit contract.
// `create` mirrors a click on the OPageHeader's "New job" button;
// `clear-filters` resets the search + status filter inline.
function onEmptyAction(id?: string) {
  if (id === "create") emit("create");
  else if (id === "clear-filters") {
    emit("update:search", "");
    statusFilters.value = [];
  }
}

function statusLabel(status: EvalJobStatus) {
  return t(`onlineEvals.jobStatus.${status}`);
}

function scorerCountText(row: EvalJob) {
  const count = (row.scorers || []).length;
  return t("onlineEvals.job.scorerCount", { count });
}

function targetScopeLabel(row: EvalJob) {
  return t(`onlineEvals.job.targetScopes.${targetScopeOf(row)}`);
}

function rowCreated(row: EvalJob) {
  return Number(
    valueOf(row, "createdAt", "created_at") || valueOf(row, "updatedAt", "updated_at") || 0,
  );
}

const HEALTH_SEVERITY: Record<EvalJobHealthState | "none", number> = {
  none: 0,
  no_recent_runs: 1,
  healthy: 2,
  catching_up: 3,
  degraded: 4,
  waiting_for_credentials: 5,
  scheduler_error: 6,
};

const HEALTH_LABELS: Record<EvalJobHealthState, I18nKey> = {
  healthy: "onlineEvals.job.health.healthy",
  degraded: "onlineEvals.job.health.degraded",
  waiting_for_credentials: "onlineEvals.job.health.waitingForCredentials",
  no_recent_runs: "onlineEvals.job.health.noRecentRuns",
  catching_up: "onlineEvals.job.health.catchingUp",
  scheduler_error: "onlineEvals.job.health.schedulerError",
};

function healthOf(row: EvalJob): EvalJobHealth | undefined {
  return row.health ?? undefined;
}

function lastErrorOf(row: EvalJob): EvalJobLastError | undefined {
  return healthOf(row)?.lastError ?? undefined;
}

function healthLabel(row: EvalJob): I18nText {
  const health = healthOf(row);
  if (!health) return raw("—");
  // Health measures a 15-minute window; a job that scored earlier in the
  // 24-hour lookback says when it last scored instead of a bare "Healthy".
  // (One whose newest outcome there is an error is degraded, not healthy.)
  if (health.state === "healthy" && !health.recentRuns && health.lastSuccessAt) {
    return t("onlineEvals.job.health.lastScored", { time: microsAgo(health.lastSuccessAt) });
  }
  return t(HEALTH_LABELS[health.state]);
}

function healthDetail(row: EvalJob): I18nText | null {
  const health = healthOf(row);
  if (health?.state === "catching_up") {
    return t("onlineEvals.job.health.catchingUpDetail", { time: microsAgo(health.cursorAt) });
  }
  if (health?.state === "scheduler_error" && health.schedulerError) {
    return raw(health.schedulerError);
  }
  return null;
}

function healthCursor(row: EvalJob): I18nText | null {
  const health = healthOf(row);
  if (!health?.cursorAt || health.state === "catching_up") return null;
  return t("onlineEvals.job.health.scoredUpTo", { time: microsAgo(health.cursorAt) });
}

function healthSkipped(row: EvalJob): I18nText | null {
  const health = healthOf(row);
  if (!health?.skippedFrom || !health.skippedTo) return null;
  return t("onlineEvals.job.health.skipped", {
    from: microsAgo(health.skippedFrom),
    to: microsAgo(health.skippedTo),
  });
}

function healthSummary(row: EvalJob): I18nText {
  const health = healthOf(row);
  return t("onlineEvals.job.health.summary", {
    errors: health?.recentErrors ?? 0,
    runs: health?.recentRuns ?? 0,
  });
}

function healthSince(row: EvalJob): I18nText {
  return t("onlineEvals.job.health.since", { time: microsAgo(healthOf(row)?.since) });
}

function healthChecked(row: EvalJob): I18nText {
  return t("onlineEvals.job.health.checked", { time: microsAgo(healthOf(row)?.evaluatedAt) });
}

function microsAgo(micros: number | null | undefined): string {
  return micros ? relativeTime(micros / 1000, t) : "—";
}

function lastErrorKind(row: EvalJob): I18nText {
  return errorKindLabel(lastErrorOf(row)?.kind ?? "", t);
}

function lastErrorAgo(row: EvalJob): string {
  const at = lastErrorOf(row)?.at;
  // `at` is the span's `_timestamp`, in microseconds.
  return at ? relativeTime(at / 1000, t) : "—";
}

function lastErrorMessage(row: EvalJob): I18nText {
  const error = lastErrorOf(row);
  return raw(error?.message || error?.kind || "");
}

// Unpriced calls or a failed/forbidden read make spend unknown, never $0.
const store = useStore();
const org = () => store.state.selectedOrganization?.identifier ?? "";
const { executeQueryOnce, cancelAll: cancelSpend } = useLLMStreamQuery({ cancelOnServer: true });
const pricingRoute = computed(() => pricingGapsRoute("_evaluator", org()));
// Null until read: a job shows "—" until its spend is read, never a placeholder $0.
const spendById = ref<Record<string, JobSpend> | SpendError | null>(null);
const spentIds = computed(() =>
  props.rows
    .filter((row) => statusOf(row) === "active" || statusOf(row) === "paused")
    .map((row) => row.id),
);
let spendSeq = 0;
async function loadSpend(ids: string[]) {
  const mine = ++spendSeq;
  const spend = await loadSpendToday(ids, {
    fields: () => evaluatorFields(org()),
    query: (sql, startUs, endUs) => executeQueryOnce(sql, startUs, endUs),
  });
  if (mine === spendSeq) spendById.value = spend;
}
// The list read is the parent's; the spend reads are this table's.
function cancel() {
  spendSeq++;
  cancelSpend();
  emit("cancel");
}
onBeforeUnmount(() => {
  spendSeq++;
  cancelSpend();
});
// Every list read (including Refresh) hands over new rows, so spend refreshes with them.
watch(
  () => props.rows,
  () => void loadSpend(spentIds.value),
  { immediate: true },
);

/** Today's spend of an active or paused job (null for the rest and until read), or why it could not be read. */
function spendOf(row: EvalJob): JobSpend | SpendError | null {
  if (!spentIds.value.includes(row.id) || !spendById.value) return null;
  if (typeof spendById.value === "string") return spendById.value;
  return spendById.value[row.id] ?? null;
}

function unpricedCalls(row: EvalJob): number {
  const spend = spendOf(row);
  return spend && typeof spend !== "string" ? spend.unpricedCalls : 0;
}

function overBudget(row: EvalJob): boolean {
  const budget = row.budget?.dailyUsd;
  const spend = spendOf(row);
  return budget != null && !!spend && typeof spend !== "string" && spend.usd >= budget;
}

function spendText(row: EvalJob): string {
  const spend = spendOf(row);
  const spent = formatUsd(spend && typeof spend !== "string" ? spend.usd : 0);
  return row.budget ? `${spent} / ${formatUsd(row.budget.dailyUsd)}` : spent;
}

const budgetPausedRows = computed(() => props.rows.filter(isBudgetPaused));

function budgetPausedText(row: EvalJob): I18nText {
  return t("evalSpend.list.banner", { name: row.name, ...budgetPauseFacts(row, Date.now()) });
}

function budgetLifted(row: EvalJob): boolean {
  return isBudgetLifted(row, Date.now());
}

useShortcuts([
  {
    id: "evalJobsRefresh",
    handler: () => {
      if (!isInputFocused()) emit("refresh");
    },
  },
]);
</script>
