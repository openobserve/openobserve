<template>
  <EvalListShell data-test="scorer" :show-empty="false">
    <template #table>
      <OTable
        v-model:selected-ids="selectedIds"
        selection="multiple"
        data-test="scorer-list-table"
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
        table-id="scorer-list"
        width="100%"
        class="h-full w-full"
        @row-click="(row: any) => $emit('view', row)"
      >
        <template #toolbar>
          <OStatStrip
            :items="summaryStats"
            :loading="loading"
            selectable
            :row="false"
            multiple
            :selected-keys="typeFilters"
            default-key="all"
            class="max-md:order-last"
            data-test="scorer-list-summary"
            @update:selected-keys="typeFilters = $event as ScorerType[]"
          />
          <OSearchInput
            :model-value="search"
            class="min-w-0 flex-1 md:min-w-48"
            :placeholder="t('onlineEvals.scorer.searchPlaceholder')"
            data-test="scorer-list-search-input"
            clearable
            @update:model-value="$emit('update:search', $event as string)"
          />
        </template>

        <template #toolbar-trailing>
          <AiRefreshControls
            data-test="scorer-list"
            :is-loading="refreshing || loading"
            :last-run-at="lastRunAt"
            shortcut-id="scorersRefresh"
            @refresh="emit('refresh')"
            @cancel="emit('cancel')"
          />
        </template>

        <template #empty>
          <div class="flex items-center justify-center py-8">
            <OEmptyState
              v-if="cancelled"
              size="hero"
              preset="page-cancelled"
              data-test="scorer-cancelled"
              @action="emit('refresh')"
            />
            <!-- Special-case empty: the org has no LLM providers yet. LLM Judge
                 scorers (the most common type) can't be created without one, so
                 we surface a dedicated provider-onboarding card. Rendered inside
                 the table's #empty slot (not EvalListShell's) so the search bar
                 and column header stay visible — consistent with the no-scorers
                 state and the Eval Jobs / Score Configs list pages. Reuses the
                 shared `no-llm-providers` preset with scorer-specific copy. -->
            <OEmptyState
              v-else-if="showNoProvidersState"
              size="hero"
              preset="no-llm-providers"
              :title="t('onlineEvals.scorer.noProviders.title')"
              :description="t('onlineEvals.scorer.noProviders.description')"
              data-test="scorer-no-providers-state"
              @action="(id) => id === 'create' && $emit('add-provider')"
            />
            <OEmptyState
              v-else
              size="hero"
              preset="no-scorers"
              :filtered="hasFilters"
              :actions="[
                {
                  id: 'create',
                  icon: 'add',
                  titleKey: 'emptyState.noScorers.action',
                  descriptionKey: 'emptyState.noScorers.actionDesc',
                },
                {
                  id: 'import',
                  icon: 'upload-file',
                  titleKey: 'emptyState.noScorers.import',
                  descriptionKey: 'emptyState.noScorers.importDesc',
                },
              ]"
              data-test="scorer-empty-state"
              @action="onEmptyAction"
            />
          </div>
        </template>

        <template #selection-actions>
          <OButton
            variant="outline"
            size="sm"
            icon-left="download"
            data-test="scorer-bulk-export-btn"
            @click="handleBulkExport"
          >
            {{ t("common.export") }}
          </OButton>
        </template>

        <template #cell-name="{ row }">
          <div class="flex min-w-0 items-center gap-2">
            <OTruncatedText>{{ row.name }}</OTruncatedText>
            <EditorDraftDot
              v-if="scorerDrafts.ids.has(entityId(row))"
              :saved-at="scorerDrafts.savedAt(entityId(row))"
              class="shrink-0"
              :data-test="`scorer-list-${entityId(row)}-draft-dot`"
            />
          </div>
        </template>

        <template #cell-type="{ row }">
          <OTag type="scorerType" :value="scorerTypeOf(row)" />
        </template>

        <template #cell-produces="{ row }">
          {{ producesLabel(row) || "—" }}
        </template>

        <template #cell-version="{ row }">
          <span class="tabular-nums">{{ t("onlineEvals.versionPrefix") }}{{ row.version }}</span>
        </template>

        <template #cell-usedBy="{ row }">
          <span class="tabular-nums">{{ usedByText(row) }}</span>
        </template>

        <template #cell-actions="{ row }">
          <div class="actions-container flex items-center">
            <OButton
              :data-test="`scorer-list-${row.name}-edit-btn`"
              data-row-action="edit"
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
              :data-test="`scorer-list-${row.name}-export-btn`"
              variant="ghost"
              size="icon-sm"
              :aria-label="t('onlineEvals.actions.export')"
              icon-left="download"
              class="max-md:hidden"
              @click.stop="$emit('export', row)"
            >
              <OTooltip side="bottom" :content="t('onlineEvals.actions.export')" />
            </OButton>
            <OButton
              :data-test="`scorer-list-${row.name}-delete-btn`"
              data-row-action="delete"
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
                  data-test="scorer-list-row-more-actions"
                  @click.stop
                />
              </template>
              <ODropdownItem
                icon-left="edit"
                class="md:hidden"
                :data-test="`scorer-list-${row.name}-edit-btn-menu`"
                @select="$emit('edit', row)"
              >
                <span>{{ t("onlineEvals.actions.edit") }}</span>
              </ODropdownItem>
              <ODropdownItem
                icon-left="download"
                class="md:hidden"
                :data-test="`scorer-list-${row.name}-export-btn-menu`"
                @select="$emit('export', row)"
              >
                <span>{{ t("onlineEvals.actions.export") }}</span>
              </ODropdownItem>
              <ODropdownItem
                icon-left="delete"
                variant="destructive"
                class="md:hidden"
                :data-test="`scorer-list-${row.name}-delete-btn-menu`"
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
import AiRefreshControls from "@/enterprise/components/AIObservability/AiRefreshControls.vue";
import { computed, ref } from "vue";
import { useI18nTyped, raw } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import OTable from "@/lib/core/Table/OTable.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import { COL } from "@/lib/core/Table/OTable.types";
import type {
  EvalJob,
  Provider,
  ScoreConfig,
  Scorer,
  ScorerType,
} from "@/services/online-evals.service";
import { entityId, scorerTypeOf, valueOf } from "./utils/evalEntity";
import EvalListShell from "./EvalListShell.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import { useNumberedRows } from "./composables/useNumberedRows";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import { useEditorDraftIds } from "@/composables/useEditorDraft";
import type { ForbiddenState } from "@/utils/featureGate";
import { matchesAnyKey } from "@/utils/filterKeys";

const props = defineProps<{
  rows: Scorer[];
  allScorers: Scorer[];
  jobs: EvalJob[];
  scoreConfigs: ScoreConfig[];
  providers: Provider[];
  search: string;
  loading?: boolean;
  /** A Cancel cut the first load short, so the empty list is not "none yet". */
  cancelled?: boolean;
  forbidden?: ForbiddenState;
  /** Epoch-ms of the last list read, for the refresh button's age label. */
  lastRunAt?: number | null;
  /** A reload is in flight — spins the refresh button and blocks a second click. */
  refreshing?: boolean;
}>();

const emit = defineEmits<{
  (e: "update:search", value: string): void;
  (e: "create"): void;
  (e: "edit", row: Scorer): void;
  (e: "view", row: Scorer): void;
  (e: "delete", row: Scorer): void;
  (e: "imported"): void;
  (e: "import-custom"): void;
  (e: "open-library"): void;
  (e: "export", row: Scorer): void;
  (e: "export-bulk", ids: string[]): void;
  (e: "add-provider"): void;
  (e: "refresh"): void;
  (e: "cancel"): void;
}>();

const { t } = useI18nTyped();
const scorerDrafts = useEditorDraftIds("eval_scorer");
const typeFilters = ref<ScorerType[]>([]);
const selectedIds = ref<string[]>([]);

function handleBulkExport() {
  const ids = [...selectedIds.value];
  selectedIds.value = [];
  emit("export-bulk", ids);
}

const columns = computed(() =>
  [
    {
      id: "#",
      header: raw("#"),
      accessorKey: "#",
      sortable: false,
      size: 56,
      meta: { align: "left" },
    },
    {
      id: "name",
      header: t("onlineEvals.scorer.columns.name"),
      accessorKey: "name",
      sortable: true,
      size: COL.name,
      minSize: 160,
      // `flex` (not `autoWidth`): fills leftover width on load AND stays
      // resizable — matches Dashboards/AlertList; `autoWidth` has no resize grip.
      meta: { align: "left", flex: true },
    },
    {
      id: "type",
      header: t("onlineEvals.scorer.columns.type"),
      accessorFn: (row: Scorer) => scorerTypeOf(row),
      sortable: true,
      size: COL.type,
      meta: { align: "left" },
    },
    {
      id: "produces",
      header: t("onlineEvals.scorer.columns.produces"),
      accessorFn: (row: Scorer) => producesLabel(row),
      sortable: true,
      size: 140,
      meta: { align: "left" },
    },
    {
      id: "version",
      header: t("onlineEvals.scorer.columns.version"),
      accessorKey: "version",
      sortable: true,
      size: COL.version,
      meta: { align: "right" },
    },
    {
      id: "usedBy",
      header: t("onlineEvals.scorer.columns.usedBy"),
      accessorFn: (row: Scorer) => usedByCount(row),
      sortable: true,
      size: COL.count,
      meta: { align: "right" },
    },
    {
      id: "actions",
      header: t("onlineEvals.scorer.columns.actions"),
      sortable: false,
      isAction: true,
      size: 140,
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
    matchesAnyKey(typeFilters.value, row, (r, key) => scorerTypeOf(r) === key),
  ),
);

const numberedRows = useNumberedRows(filteredRows);

// Type breakdown for the summary strip (over all scorers, so the counts stay
// stable as you filter). Tiles double as filters wired to `typeFilters`.
const typeCounts = computed(() => {
  const rows = props.rows || [];
  let llm = 0;
  let remote = 0;
  let code = 0;
  for (const r of rows) {
    const ty = scorerTypeOf(r);
    if (ty === "llm_judge") llm += 1;
    else if (ty === "remote") remote += 1;
    else if (ty === "code") code += 1;
  }
  return { llm, remote, code, total: rows.length };
});
const summaryStats = computed<StatItem[]>(() => {
  const c = typeCounts.value;
  const has = c.total > 0;
  const v = (n: number): string | number => (has ? n : "—");
  const share = has ? c.total : undefined;
  return [
    {
      key: "llm_judge",
      label: t("onlineEvals.scorer.badgeLlm"),
      value: v(c.llm),
      icon: "auto-awesome",
      tone: "blue",
      max: share,
      dataTest: "scorer-summary-llm",
    },
    {
      key: "remote",
      label: t("onlineEvals.scorer.badgeRemote"),
      value: v(c.remote),
      icon: "cloud",
      tone: "teal",
      max: share,
      dataTest: "scorer-summary-remote",
    },
    {
      key: "code",
      label: t("codeScorer.summaryLabel"),
      value: v(c.code),
      icon: "code",
      tone: "purple",
      max: share,
      dataTest: "scorer-summary-code",
    },
    {
      key: "all",
      label: t("onlineEvals.summaryAll"),
      value: v(c.total),
      icon: "format-list-bulleted",
      tone: "primary",
      dataTest: "scorer-summary-all",
    },
  ];
});

// When the org has no providers AND no scorers yet, surface a dedicated
// provider-onboarding screen instead of the standard empty state. LLM Judge
// scorers (the most common type) can't be created without a provider, so
// nudging the user there first avoids a dead-end. This renders inside the
// OTable's #empty slot (not EvalListShell's) so the search bar + column
// header stay visible, matching the other eval list pages.
const showNoProvidersState = computed(
  () =>
    !props.loading &&
    props.allScorers.length === 0 &&
    !props.search &&
    !typeFilters.value.length &&
    props.providers.length === 0,
);

// For everything else the OTable always renders (so the search + type
// filter widgets stay visible). OEmptyState lives inside the table's
// #empty slot and switches between the first-run and "Clear filters"
// variants via `:filtered`.
const hasFilters = computed(() => !!props.search?.trim() || typeFilters.value.length > 0);

function onEmptyAction(id?: string) {
  if (id === "create") emit("create");
  else if (id === "import") emit("import-custom");
  else if (id === "clear-filters") {
    emit("update:search", "");
    typeFilters.value = [];
  }
}

function producesLabel(row: Scorer) {
  const id = String(valueOf(row, "producesScoreConfigId", "produces_score_config_id") || "");
  if (!id) return "";
  const cfg = props.scoreConfigs.find((c) => entityId(c) === id);
  return cfg?.name || id;
}

function usedByCount(row: Scorer) {
  const scorerId = entityId(row);
  return props.jobs.filter((job) =>
    (job.scorers || []).some((ref) =>
      typeof ref === "string" ? ref === scorerId : ref.id === scorerId,
    ),
  ).length;
}

function usedByText(row: Scorer) {
  return t("onlineEvals.scorer.usedByJob", { count: usedByCount(row) });
}

useShortcuts([
  {
    id: "scorersRefresh",
    handler: () => {
      if (!isInputFocused()) emit("refresh");
    },
  },
]);
</script>
