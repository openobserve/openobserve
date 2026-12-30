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

<!--
  Queues — stateful review to-do lists with pinned Score Config versions and an
  optional target Dataset. A row opens the queue detail; the Review action goes
  straight to the Workbench.
-->
<template>
  <OPageLayout
    data-test="ai-queues-page"
    :title="t('aiObservability.nav.queues')"
    icon="fact-check"
    bleed
    :scroll="false"
  >
    <template #actions>
      <OButton variant="primary" size="sm" data-test="ai-queues-new-btn" @click="openCreate">
        {{ t("aiObservability.queues.newButton") }}
      </OButton>
    </template>

    <div class="bg-card-glass-bg flex h-full min-h-0 flex-col" data-test="ai-queues-list-page">
      <OTable
        data-test="ai-queues-list-table"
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
        table-id="ai-queues-list"
        width="100%"
        class="h-full w-full"
        @row-click="openDetail"
      >
        <template #toolbar-trailing>
          <AiRefreshControls
            shortcut-id="aiQueuesRefresh"
            data-test="ai-queues"
            :is-loading="fetching"
            :last-run-at="lastUpdatedAt"
            :cancellable="false"
            @refresh="refreshQueues"
          />
        </template>

        <template #toolbar>
          <OSearchInput
            v-model="search"
            class="min-w-0 flex-1"
            :placeholder="t('aiObservability.queues.searchPlaceholder')"
            data-test="ai-queues-list-search-input"
            clearable
          />
        </template>

        <template #empty>
          <div class="flex items-center justify-center py-8">
            <OEmptyState
              size="hero"
              preset="no-queues"
              :filtered="Boolean(search)"
              data-test="ai-queues-empty-state"
              @action="openCreate"
            />
          </div>
        </template>

        <template #cell-description="{ row }">
          <span class="text-text-secondary">{{ row.description || "—" }}</span>
        </template>

        <template #cell-scoreConfigs="{ row }">
          <OTruncatedText
            v-if="row.scoreConfigs.length"
            as="div"
            class="flex flex-nowrap items-center gap-1"
            :tooltip="scorerListLabel(row.scoreConfigs)"
          >
            <OTag
              v-for="cfg in row.scoreConfigs"
              :key="cfg.scoreConfigId"
              :variant="isStale(cfg) ? 'orange-soft' : 'default-soft'"
              shape="rounded"
              class="shrink-0"
            >
              {{ scorerLabel(cfg) }}
            </OTag>
          </OTruncatedText>
          <span v-else class="text-text-secondary">—</span>
        </template>

        <template #cell-targetDataset="{ row }">
          <span v-if="row.targetDatasetName" class="flex items-center gap-1.5">
            <OIcon name="table-chart" size="sm" class="text-text-secondary shrink-0" />
            <OTruncatedText>{{ row.targetDatasetName }}</OTruncatedText>
          </span>
          <span v-else class="text-text-secondary">—</span>
        </template>

        <template #cell-progress="{ row }">
          <div class="flex min-w-0 flex-col gap-1">
            <div class="flex items-center justify-between gap-2 text-xs tabular-nums">
              <span class="text-text-secondary">
                {{
                  t("aiObservability.queues.reviewedCount", {
                    reviewed: row.reviewedCount,
                    total: row.totalCount,
                  })
                }}
              </span>
              <span
                :class="
                  isCleared(row)
                    ? 'text-status-success-text font-semibold'
                    : 'text-text-body font-semibold'
                "
              >
                {{ percent(row) }}%
              </span>
            </div>
            <OProgressBar
              :value="fraction(row)"
              :variant="isCleared(row) ? 'success' : 'default'"
              size="sm"
            />
          </div>
        </template>

        <template #cell-updatedAt="{ row }">
          <OTimeCell :value="row.updatedAt" unit="ms" mode="relative" :empty-label="DASH" />
        </template>

        <template #cell-actions="{ row }">
          <div class="flex items-center justify-end gap-1">
            <OButton
              variant="ghost"
              size="icon-sm"
              icon-left="edit"
              :data-test="`ai-queues-edit-${row.id}`"
              @click.stop="openEdit(row)"
            >
              <OTooltip side="bottom" :content="t('common.edit')" />
            </OButton>
            <OButton
              variant="ghost-destructive"
              size="icon-sm"
              icon-left="delete"
              :data-test="`ai-queues-delete-${row.id}`"
              @click.stop="removeQueue(row)"
            >
              <OTooltip side="bottom" :content="t('common.delete')" />
            </OButton>
            <OTag
              v-if="isCleared(row)"
              variant="success-soft"
              icon="check-circle"
              data-test="ai-queues-cleared"
            >
              {{ t("aiObservability.queues.cleared") }}
            </OTag>
            <OButton
              v-else
              variant="ghost"
              size="icon-sm"
              icon-left="play-arrow"
              :aria-label="t('aiObservability.queues.review')"
              data-test="ai-queues-review-btn"
              @click.stop="startReviewing(row)"
            >
              <OTooltip side="bottom" :content="t('aiObservability.queues.review')" />
            </OButton>
          </div>
        </template>
      </OTable>
    </div>

    <ODrawer
      v-model:open="createOpen"
      side="right"
      size="lg"
      :title="
        editingQueue
          ? t('aiObservability.queues.editTitle')
          : t('aiObservability.queues.create.title')
      "
      form-id="new-queue-form"
      :primary-button-label="t('common.save')"
      :secondary-button-label="t('common.cancel')"
      :primary-button-loading="isSubmitting"
      data-test="ai-queues-create-drawer"
      @click:secondary="createOpen = false"
    >
      <OForm id="new-queue-form" :form="form">
        <div class="flex flex-col gap-4">
          <OFormInput
            name="name"
            :label="t('aiObservability.queues.create.nameLabel')"
            :placeholder="t('aiObservability.queues.create.namePlaceholder')"
            required
            data-test="ai-queues-create-name"
          />
          <OFormTextarea
            name="description"
            :label="t('aiObservability.queues.create.descriptionLabel')"
            :placeholder="t('aiObservability.queues.create.descriptionPlaceholder')"
            :rows="3"
            data-test="ai-queues-create-description"
          />

          <!-- Score Configs (required) — bind one or more, pin each to a version -->
          <div class="flex flex-col gap-2">
            <OSelect
              :model-value="addConfigModel"
              :options="availableConfigOptions"
              label-key="label"
              value-key="value"
              multiple
              :label="t('aiObservability.queues.create.scoreConfigsLabel')"
              required
              :placeholder="scoreConfigPlaceholder"
              :disabled="!availableConfigs.length"
              :error-message="scoreConfigsError ? raw(scoreConfigsError) : undefined"
              class="w-full"
              data-test="ai-queues-create-add-config"
              @update:model-value="onAddConfig"
            >
              <template #tooltip>
                <OTooltip
                  :content="t('aiObservability.queues.create.scoreConfigsHint')"
                  max-width="20rem"
                />
              </template>
            </OSelect>
            <div
              v-if="formValues.scoreConfigs.length"
              class="divide-border-default flex flex-col divide-y"
            >
              <div
                v-for="(cfg, i) in formValues.scoreConfigs"
                :key="cfg.scoreConfigId"
                class="text-text-body flex items-center gap-2.5 py-2 text-xs"
                :data-test="`ai-queues-create-config-${cfg.scoreConfigId}`"
              >
                <OTruncatedText as="strong" class="flex-1 font-mono">{{ cfg.name }}</OTruncatedText>
                <OTag type="evalDataType" :value="cfg.dataType" class="shrink-0" />
                <OIcon name="keep-outline" size="sm" class="text-text-secondary shrink-0">
                  <OTooltip :content="t('aiObservability.queues.create.pin')" />
                </OIcon>
                <OSelect
                  :model-value="cfg.version"
                  :options="versionOptions(cfg.scoreConfigId)"
                  label-key="label"
                  value-key="value"
                  width="xs"
                  :searchable="false"
                  class="shrink-0"
                  data-test="ai-queues-create-config-version"
                  @update:model-value="(v: unknown) => setConfigVersion(i, Number(v))"
                />
                <OButton
                  variant="ghost"
                  size="icon-sm"
                  icon-left="close"
                  :aria-label="t('common.remove')"
                  data-test="ai-queues-create-config-remove"
                  @click="removeConfig(i)"
                />
              </div>
            </div>
          </div>

          <!-- Target dataset (optional) -->
          <OSelect
            :model-value="formValues.targetDatasetId"
            :options="datasetOptions"
            label-key="label"
            value-key="value"
            :label="t('aiObservability.queues.create.targetDatasetLabel')"
            :placeholder="t('aiObservability.queues.create.targetDatasetNone')"
            clearable
            class="w-full"
            data-test="ai-queues-create-target-dataset"
            @update:model-value="setTargetDataset"
          >
            <template #tooltip>
              <OTooltip
                :content="t('aiObservability.queues.create.targetDatasetHint')"
                max-width="20rem"
              />
            </template>
          </OSelect>
        </div>
      </OForm>
    </ODrawer>
  </OPageLayout>
</template>

<script setup lang="ts">
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import AiRefreshControls from "@/enterprise/components/AIObservability/AiRefreshControls.vue";
import { useQuery } from "@tanstack/vue-query";
import { llmQueuesQuery } from "@/services/llm-queues.service.queries";
import { computed, onMounted, ref } from "vue";
import { raw, type I18nText, useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import { useRoute, useRouter } from "vue-router";
import { watchPaletteAdd } from "@/utils/paletteIntent";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import { firstFieldError } from "@/lib/forms/Form/fieldError";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { toast } from "@/lib/feedback/Toast/useToast";
import { forbiddenState } from "@/utils/featureGate";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { useNumberedRows } from "@/enterprise/components/onlineEvals/composables/useNumberedRows";
import llmQueuesService, {
  type LlmQueue,
  type LlmQueueBinding,
  type LlmScoreConfigOption,
} from "@/services/llm-queues.service";
import llmDatasetsService from "@/services/llm-datasets.service";
import { makeQueueFormSchema, type QueueForm, type QueueBoundConfig } from "./QueueForm.schema";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";

defineOptions({ name: "AIQueuesPage" });

const { t } = useI18nTyped();

// Absent values read as the same em dash everywhere.
const DASH = raw("—");
const store = useStore();
const router = useRouter();
const route = useRoute();
const { confirm } = useConfirmDialog();

const orgId = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
const orgQuery = computed(() => ({ org_identifier: orgId.value }));

const queuesList = useQuery(() =>
  Object.assign(llmQueuesQuery(orgId.value), { enabled: !!orgId.value }),
);

// The list is the query, not a copy of it: a write that invalidates the scope
// repaints these rows with no wiring here.
const queues = computed<LlmQueue[]>(() => (queuesList.data.value ?? []) as LlmQueue[]);
const loading = queuesList.isPending;
// Request in flight with rows still on screen — the refresh control's spinner.
const fetching = queuesList.isFetching;
// Epoch ms of the last successful read — drives the button's "1m ago" label.
const lastUpdatedAt = queuesList.dataUpdatedAt;
// A 403 lands in the query's error rather than a loader's catch, so derive the no-access state from it.
const forbidden = computed(() => {
  const e: any = queuesList.error.value;
  return forbiddenState(e) || e?.status === 403;
});
const search = ref("");

const numberedRows = useNumberedRows(queues);

// Counts come straight off the list row — no client-side sweep of Queue Items.
function isCleared(row: LlmQueue): boolean {
  return row.totalCount > 0 && row.reviewedCount >= row.totalCount;
}

function fraction(row: LlmQueue): number {
  if (!row.totalCount) return 0;
  return row.reviewedCount / row.totalCount;
}

function percent(row: LlmQueue): number {
  return Math.round(fraction(row) * 100);
}

function isStale(cfg: LlmQueueBinding): boolean {
  return cfg.latestVersion !== undefined && cfg.latestVersion > cfg.version;
}

const columns = computed<OTableColumnDef[]>(() => [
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
    header: t("aiObservability.queues.columns.name"),
    accessorKey: "name",
    sortable: true,
    size: COL.name,
    minSize: 160,
    meta: { align: "left", flex: true },
  },
  {
    id: "description",
    header: t("aiObservability.queues.columns.description"),
    accessorKey: "description",
    hideable: true,
    sortable: false,
    size: 240,
    meta: { align: "left" },
  },
  {
    id: "progress",
    header: t("aiObservability.queues.columns.progress"),
    accessorKey: "reviewedCount",
    hideable: true,
    sortable: true,
    size: 200,
    meta: { align: "left" },
  },
  {
    id: "scoreConfigs",
    header: t("aiObservability.queues.columns.scoreConfigs"),
    accessorKey: "scoreConfigs",
    hideable: true,
    sortable: false,
    size: 300,
    meta: { align: "left" },
  },
  {
    id: "targetDataset",
    header: t("aiObservability.queues.columns.targetDataset"),
    accessorKey: "targetDatasetName",
    hideable: true,
    sortable: true,
    size: 200,
    meta: { align: "left" },
  },
  {
    id: "updatedAt",
    header: t("aiObservability.queues.columns.updated"),
    accessorKey: "updatedAt",
    hideable: true,
    sortable: true,
    size: COL.createdAt,
    meta: { align: "left" },
  },
  {
    id: "actions",
    header: t("aiObservability.queues.columns.actions"),
    accessorKey: "actions",
    sortable: false,
    isAction: true,
    size: 176,
    meta: { align: "right" },
  },
]);

// Opening this page costs TWO requests: the queue list, plus the Dataset catalog
// that resolves `targetDatasetId` into the name the Target Dataset column shows
// (the queue row carries only the ID — TODO(BE): add `targetDatasetName`). That
// same catalog feeds the create drawer's dataset picker, so it's fetched once.
//
// What used to load here and no longer does: the Queue Item sweep (every item in
// the org, reduced client-side to two integers per row — TODO(BE):
// reviewedCount/totalCount on the row) and the Score Config catalog (1 request
// + 1 `/versions` request PER config), which is drawer-only and now loads on
// first open.
// Named handler: binding refresh straight to @click puts the MouseEvent in
// `force`.
const refreshQueues = () => refresh(true);

useShortcuts([
  {
    id: "aiQueuesRefresh",
    handler: () => {
      if (!isInputFocused()) refreshQueues();
    },
  },
]);

async function refresh(force = true) {
  if (!orgId.value) return;
  try {
    // ONE request: the list row now carries targetDatasetName and the review
    // counts, so nothing else is needed to render the table. The Score Config
    // and Dataset catalogs are create-drawer concerns and load on first open.
    if (force) await queuesList.refetch();
    // Org-wide catalogs, so a manual refresh invalidates them; the next drawer
    // open re-fetches.
    optionsLoaded.value = false;
  } catch {
    if (!forbidden.value) {
      toast({ variant: "error", message: t("aiObservability.queues.loadError") });
    }
  } finally {
    loading.value = false;
  }
}

// A row opens the queue itself (what is in it, scored against what); Review is
// the shortcut that skips the detour and starts the Workbench.
function openDetail(row: LlmQueue) {
  router.push({ name: "aiQueueDetail", params: { id: row.id }, query: orgQuery.value });
}

function startReviewing(row: LlmQueue) {
  // `from` records the entry point: Review here skips the detail page, so the
  // Workbench's back must return to this list rather than a page never visited.
  router.push({
    name: "aiQueueWorkbench",
    params: { id: row.id },
    query: { ...orgQuery.value, from: "queues" },
  });
}

// ── Create drawer (useOForm + Zod — mirrors ScoreConfigDialog) ──
// This component OWNS <OForm>: name/description are name-bound OForm* inputs; the
// bespoke controls (score-config bindings and target dataset) bridge
// into the one form via `form.setFieldValue` and read back through `formValues`.
const createOpen = ref(false);
// The row being edited; null while the drawer creates a queue.
const editingQueue = ref<LlmQueue | null>(null);
const configOptions = ref<LlmScoreConfigOption[]>([]);
const datasetOptions = ref<{ label: I18nText; value: string }[]>([]);
// The Score Config catalog is DRAWER-only and costs 1 + N requests (the catalog,
// then one `/versions` call per config to expose pinnable versions), so it's
// fetched on first open instead of on page load. `optionsLoaded` survives
// close/reopen; refresh() clears it. `datasetOptions` needs no lazy load — the
// list already fetched that catalog for the Target Dataset column.
const optionsLoaded = ref(false);
const optionsLoading = ref(false);

async function ensureCreateOptions() {
  if (!orgId.value || optionsLoaded.value || optionsLoading.value) return;
  optionsLoading.value = true;
  try {
    const [configs, datasets] = await Promise.all([
      llmQueuesService.listScoreConfigOptions(orgId.value),
      llmDatasetsService.list(orgId.value),
    ]);
    configOptions.value = configs;
    datasetOptions.value = datasets.map((dataset) => ({
      label: raw(dataset.name),
      value: dataset.id,
    }));
    optionsLoaded.value = true;
  } catch {
    toast({ variant: "error", message: t("aiObservability.queues.optionsLoadError") });
  } finally {
    optionsLoading.value = false;
  }
}

const emptyForm = (): QueueForm => ({
  name: "",
  description: "",
  scoreConfigs: [],
  targetDatasetId: "",
});

const form = useOForm<QueueForm>({
  defaultValues: emptyForm(),
  schema: makeQueueFormSchema(t),
  onSubmit: save,
});
const formValues = form.useStore((s: any) => s.values as QueueForm);
const isSubmitting = form.useStore((s: any) => s.isSubmitting as boolean);
// Score Configs is a bespoke (non-OForm*) field, so its schema error is surfaced
// manually — the Save button stays enabled and validates on click, like the
// other forms (which don't gate Save on validity).
const scoreConfigsError = form.useStore((s: any) =>
  firstFieldError(s.fieldMeta?.scoreConfigs?.errors ?? []),
);

function setScoreConfigs(next: QueueBoundConfig[]) {
  form.setFieldValue("scoreConfigs", next);
}
function setTargetDataset(v: unknown) {
  form.setFieldValue("targetDatasetId", v == null ? "" : String(v));
}

// Configs not already bound — the "Add Score Config" picker options.
const availableConfigs = computed(() =>
  configOptions.value.filter(
    (o) => !formValues.value.scoreConfigs.some((c) => c.scoreConfigId === o.id),
  ),
);

// Searchable multi-select add-picker (mirrors the Scorer form's Score Config
// select). Tick one or more; each binds and the picker clears back to empty so
// the bound rows below stay the source of truth (no duplicate chips).
const addConfigModel = ref<string[]>([]);
const availableConfigOptions = computed(() =>
  availableConfigs.value.map((o) => ({ label: raw(o.name), value: o.id })),
);
function onAddConfig(v: unknown) {
  const ids = Array.isArray(v) ? v.map(String) : v == null ? [] : [String(v)];
  ids.forEach((id) => {
    const opt = availableConfigs.value.find((o) => o.id === id);
    if (opt) addConfig(opt);
  });
  addConfigModel.value = [];
}

const scoreConfigPlaceholder = computed(() => {
  if (availableConfigs.value.length) return t("aiObservability.queues.create.addScoreConfig");
  if (optionsLoading.value) return t("aiObservability.queues.create.loadingScoreConfigs");
  if (!configOptions.value.length) return t("aiObservability.queues.create.noScoreConfigs");
  return t("aiObservability.queues.create.allScoreConfigsAdded");
});

function configForId(id: string): LlmScoreConfigOption | undefined {
  return configOptions.value.find((o) => o.id === id);
}

/** A scorer chip is a name plus its pinned version — both server identifiers, so
 *  the whole label is raw rather than a composed translation. */
function scorerLabel(cfg: { name: string; version: number }) {
  return raw(`${cfg.name} v${cfg.version}`);
}

// The chips hold no separators in their text, so the cut-cell tooltip spells them out.
function scorerListLabel(cfgs: { name: string; version: number }[]) {
  return raw(cfgs.map((cfg) => `${cfg.name} v${cfg.version}`).join(", "));
}

function versionOptions(configId: string) {
  const cfg = configForId(configId);
  const latest = cfg?.latestVersion;
  return (cfg?.versions ?? [1]).map((v) => ({
    label:
      v === latest
        ? t("aiObservability.queues.create.versionLatest", { version: v })
        : raw(`v${v}`),
    value: v,
  }));
}

// ── Score Config bindings ──
function addConfig(opt: LlmScoreConfigOption) {
  setScoreConfigs([
    ...formValues.value.scoreConfigs,
    { scoreConfigId: opt.id, name: opt.name, dataType: opt.dataType, version: opt.latestVersion },
  ]);
}

function removeConfig(index: number) {
  setScoreConfigs(formValues.value.scoreConfigs.filter((_, i) => i !== index));
}

function setConfigVersion(index: number, version: number) {
  setScoreConfigs(
    formValues.value.scoreConfigs.map((c, i) => (i === index ? { ...c, version } : c)),
  );
}

// Open immediately, load the catalogs behind it — the name/description fields
// are usable while the Score Config and Dataset pickers fill in.
// Explicit blank values: openEdit's reset(values) replaces the form's stored defaults.
async function openCreate() {
  editingQueue.value = null;
  form.reset(emptyForm());
  createOpen.value = true;
  await ensureCreateOptions();
}

async function openEdit(row: LlmQueue) {
  editingQueue.value = row;
  form.reset({
    name: row.name,
    description: row.description ?? "",
    scoreConfigs: row.scoreConfigs.map((c) => ({
      scoreConfigId: c.scoreConfigId,
      name: c.name,
      dataType: c.dataType,
      version: c.version,
    })),
    targetDatasetId: row.targetDatasetId ?? "",
  });
  createOpen.value = true;
  await ensureCreateOptions();
}

// Runs only after the Zod schema passes (name required; ≥1 Score Config).
async function save(values: QueueForm) {
  if (!orgId.value) return;
  const editing = editingQueue.value;
  const payload = {
    name: values.name.trim(),
    description: values.description.trim() || null,
    targetDatasetId: values.targetDatasetId || null,
    scoreConfigs: values.scoreConfigs.map((c) => ({
      scoreConfigId: c.scoreConfigId,
      version: c.version,
    })),
  };
  try {
    if (editing) {
      await llmQueuesService.update(orgId.value, editing.id, payload, editing.scoreConfigs);
      toast({ variant: "success", message: t("aiObservability.queues.editSuccess") });
    } else {
      await llmQueuesService.create(orgId.value, payload);
      toast({ variant: "success", message: t("aiObservability.queues.create.success") });
    }
    createOpen.value = false;
    await refresh();
  } catch {
    toast({
      variant: "error",
      message: editing
        ? t("aiObservability.queues.editError")
        : t("aiObservability.queues.create.error"),
    });
  }
}

async function removeQueue(row: LlmQueue) {
  const ok = await confirm({
    title: t("aiObservability.queues.deleteTitle"),
    messageKeypath: "aiObservability.queues.deleteMessage",
    messageName: row.name,
    confirmLabel: t("common.delete"),
    cancelLabel: t("common.cancel"),
    confirmVariant: "destructive",
  });
  if (!ok) return;
  try {
    await llmQueuesService.remove(orgId.value, row.id);
    toast({ variant: "success", message: t("aiObservability.queues.deleteSuccess") });
    await refresh();
  } catch {
    toast({ variant: "error", message: t("aiObservability.queues.deleteError") });
  }
}

watchPaletteAdd(router, () => route.query, openCreate, { routeName: () => route.name });

// Explicitly false: onMounted passes no argument, so `refresh` would fall back
// to its force default and every visit would bypass the cache.
onMounted(() => refresh(false));
</script>
