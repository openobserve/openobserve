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
  Datasets — the first slice of the AI Observability "Annotate" section. Golden
  (MVCC) datasets that the annotation workflow feeds into, read live from
  llm-datasets.service.ts. No page-level date range — datasets are
  configuration objects, not time-series — so it uses OPageLayout directly
  rather than AiPageShell.
-->
<template>
  <OPageLayout
    data-test="ai-datasets-page"
    :title="t('aiObservability.nav.datasets')"
    :subtitle="t('aiObservability.subtitle.datasets')"
    icon="table-chart"
    bleed
    :scroll="false"
    overflow-first
  >
    <template #actions-overflow>
      <OButton
        variant="outline"
        size="sm"
        icon-left="file-import"
        data-test="ai-datasets-import-btn"
        @click="openImport"
      >
        {{ t("aiObservability.datasets.importButton") }}
      </OButton>
    </template>
    <template #actions>
      <OButton variant="primary" size="sm" data-test="ai-datasets-new-btn" @click="openCreate">
        {{ t("aiObservability.datasets.newButton") }}
      </OButton>
    </template>

    <div class="bg-card-glass-bg flex h-full min-h-0 flex-col" data-test="ai-datasets-list-page">
      <OTable
        data-test="ai-datasets-list-table"
        :data="numberedRows"
        :columns="columns"
        row-key="id"
        :loading="loading"
        :forbidden="forbidden"
        @row-click="openDetail"
        :global-filter="search"
        :show-global-filter="false"
        :page-size="20"
        :page-size-options="[20, 50, 100, 250, 500]"
        :default-columns="false"
        :enable-column-resize="true"
        :persist-columns="true"
        table-id="ai-datasets-list"
        width="100%"
        class="h-full w-full"
      >
        <template #toolbar-trailing>
          <ORefreshButton
            layout="inline"
            variant="outline"
            :last-run-at="lastUpdatedAt"
            :loading="fetching"
            data-test="ai-datasets-refresh-btn"
            @click="refreshDatasets"
          />
        </template>

        <template #toolbar>
          <OSearchInput
            v-model="search"
            class="min-w-0 flex-1"
            :placeholder="t('aiObservability.datasets.searchPlaceholder')"
            data-test="ai-datasets-list-search-input"
            clearable
          />
        </template>

        <template #empty>
          <div class="flex items-center justify-center py-8">
            <OEmptyState
              size="hero"
              preset="no-datasets"
              :filtered="Boolean(search)"
              data-test="ai-datasets-empty-state"
              @action="openCreate"
            />
          </div>
        </template>

        <template #cell-description="{ row }">
          <span class="text-text-secondary">{{ row.description || "—" }}</span>
        </template>

        <template #cell-tags="{ row }">
          <OTruncatedText
            v-if="row.tags.length"
            as="div"
            class="flex flex-nowrap items-center gap-1"
            :tooltip="tagsLabel(row.tags)"
          >
            <OTag
              v-for="tag in row.tags"
              :key="tag"
              variant="default-soft"
              shape="rounded"
              class="shrink-0"
            >
              {{ tag }}
            </OTag>
          </OTruncatedText>
          <span v-else class="text-text-secondary">—</span>
        </template>

        <template #cell-sources="{ row }">
          <OTruncatedText
            as="div"
            class="flex flex-nowrap items-center gap-1.5"
            :tooltip="sourcesLabel(row)"
          >
            <OTag variant="blue-soft" :count="row.sources.trace">
              {{ t("aiObservability.datasets.source.trace") }}
            </OTag>
            <OTag variant="purple-soft" :count="row.sources.annotation">
              {{ t("aiObservability.datasets.source.annotation") }}
            </OTag>
            <OTag variant="orange-soft" :count="row.sources.manual">
              {{ t("aiObservability.datasets.source.manual") }}
            </OTag>
          </OTruncatedText>
        </template>

        <template #cell-itemCount="{ row }">
          <span class="tabular-nums">{{ row.itemCount }}</span>
        </template>

        <template #cell-globalVersion="{ row }">
          <span class="tabular-nums">{{ versionLabel(row.writeVersion) }}</span>
        </template>

        <template #cell-updatedAt="{ row }">
          <OTimeCell :value="row.updatedAt" unit="ms" mode="relative" :empty-label="DASH" />
        </template>

        <template #cell-actions="{ row }">
          <div class="actions-container flex items-center justify-center">
            <OButton
              variant="ghost"
              size="icon-sm"
              icon-left="edit"
              class="max-md:hidden"
              :data-test="`ai-datasets-edit-${row.id}`"
              @click.stop="openEdit(row)"
            >
              <OTooltip side="bottom" :content="t('common.edit')" />
            </OButton>
            <OButton
              variant="ghost-destructive"
              size="icon-sm"
              icon-left="delete"
              class="max-md:hidden"
              :data-test="`ai-datasets-delete-${row.id}`"
              @click.stop="removeDataset(row)"
            >
              <OTooltip side="bottom" :content="t('common.delete')" />
            </OButton>
            <ODropdown side="bottom" align="end">
              <template #trigger>
                <OButton
                  :aria-label="t('common.moreActions')"
                  icon-left="more-vert"
                  variant="ghost"
                  size="icon-xs-sq"
                  class="md:hidden"
                  data-test="ai-datasets-row-more-actions"
                  @click.stop
                />
              </template>
              <ODropdownItem
                icon-left="edit"
                class="md:hidden"
                :data-test="`ai-datasets-edit-${row.id}-menu`"
                @select="openEdit(row)"
              >
                <span>{{ t("common.edit") }}</span>
              </ODropdownItem>
              <ODropdownItem
                icon-left="delete"
                variant="destructive"
                class="md:hidden"
                :data-test="`ai-datasets-delete-${row.id}-menu`"
                @select="removeDataset(row)"
              >
                <span>{{ t("common.delete") }}</span>
              </ODropdownItem>
            </ODropdown>
          </div>
        </template>
      </OTable>
    </div>

    <ODrawer
      v-model:open="createOpen"
      side="right"
      size="lg"
      :title="
        editingId
          ? t('aiObservability.datasets.editTitle')
          : importMode
            ? t('aiObservability.datasets.import.title')
            : t('aiObservability.datasets.create.title')
      "
      form-id="new-dataset-form"
      :primary-button-label="
        importMode ? t('aiObservability.datasets.import.submit') : t('common.save')
      "
      :secondary-button-label="t('common.cancel')"
      :primary-button-loading="isSubmitting"
      :close-guard="() => !isSubmitting"
      data-test="ai-datasets-create-drawer"
      @click:secondary="createOpen = false"
    >
      <OForm id="new-dataset-form" :form="form">
        <div class="flex flex-col gap-4">
          <OFormFile
            v-if="importMode"
            name="file"
            :label="t('aiObservability.datasets.detail.csvImport.fileLabel')"
            :help-text="t('aiObservability.datasets.detail.csvImport.help')"
            :max-size="DATASET_IMPORT_MAX_FILE_SIZE"
            accept=".csv,text/csv"
            required
            data-test="ai-datasets-import-file"
          />
          <OFormInput
            name="name"
            :label="t('aiObservability.datasets.create.nameLabel')"
            :placeholder="t('aiObservability.datasets.create.namePlaceholder')"
            required
            data-test="ai-datasets-create-name"
          />
          <div class="flex flex-col gap-1.5">
            <span class="inline-flex items-center gap-1">
              <span
                class="o-input-label text-compact text-input-label-text leading-tight font-medium"
              >
                {{ t("aiObservability.datasets.create.descriptionLabel") }}
              </span>
              <span class="text-text-secondary text-2xs font-normal">{{
                t("common.optional")
              }}</span>
            </span>
            <OFormTextarea
              name="description"
              :placeholder="t('aiObservability.datasets.create.descriptionPlaceholder')"
              :rows="3"
              data-test="ai-datasets-create-description"
            />
          </div>
          <div class="flex flex-col gap-1.5">
            <span class="inline-flex items-center gap-1">
              <span
                class="o-input-label text-compact text-input-label-text leading-tight font-medium"
              >
                {{ t("aiObservability.datasets.create.tagsLabel") }}
              </span>
              <span class="text-text-secondary text-2xs font-normal">{{
                t("common.optional")
              }}</span>
            </span>
            <OFormTagInput
              name="tags"
              :placeholder="t('aiObservability.datasets.create.tagsPlaceholder')"
              data-test="ai-datasets-create-tags"
            />
          </div>
        </div>
      </OForm>
    </ODrawer>
  </OPageLayout>
</template>

<script setup lang="ts">
import { useMutation, useQuery } from "@tanstack/vue-query";
import {
  importDatasetItemsMutation,
  llmDatasetsQuery,
} from "@/services/llm-datasets.service.queries";
import { computed, onMounted, ref, watch } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { setServerFieldErrors, useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import OFormTagInput from "@/lib/forms/TagInput/OFormTagInput.vue";
import { datasetFormDefaults, makeDatasetFormSchema, type DatasetForm } from "./DatasetForm.schema";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { toast } from "@/lib/feedback/Toast/useToast";
import { forbiddenState } from "@/utils/featureGate";
import { useNumberedRows } from "@/enterprise/components/onlineEvals/composables/useNumberedRows";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import OFormFile from "@/lib/forms/File/OFormFile.vue";
import llmDatasetsService, {
  DATASET_IMPORT_MAX_FILE_SIZE,
  type LlmDataset,
} from "@/services/llm-datasets.service";

defineOptions({ name: "AIDatasetsPage" });

const { t } = useI18nTyped();

// Absent values read as the same em dash everywhere.
const DASH = raw("—");

/** The `v` prefix is a version marker, not copy — same shape as the pill on the
 *  item detail drawer. */
const versionLabel = (version: number) => raw(`v${version}`);

// Tag rows hold no separators in their text, so the cut-cell tooltip spells them out.
const tagsLabel = (tags: string[]) => raw(tags.join(", "));
const sourcesLabel = (row: LlmDataset) =>
  raw(
    [
      `${t("aiObservability.datasets.source.trace")} ${row.sources.trace}`,
      `${t("aiObservability.datasets.source.annotation")} ${row.sources.annotation}`,
      `${t("aiObservability.datasets.source.manual")} ${row.sources.manual}`,
    ].join(", "),
  );
const store = useStore();
const router = useRouter();
const { confirm } = useConfirmDialog();

const orgId = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");

function openDetail(row: LlmDataset) {
  router.push({
    name: "aiDatasetDetail",
    params: { id: row.id },
    query: { org_identifier: orgId.value },
  });
}

const datasetsList = useQuery(() =>
  Object.assign(llmDatasetsQuery(orgId.value), { enabled: !!orgId.value }),
);

// The list is the query, not a copy of it: a write that invalidates the scope
// repaints these rows with no wiring here.
const datasets = computed<LlmDataset[]>(() => (datasetsList.data.value ?? []) as LlmDataset[]);
const loading = datasetsList.isPending;
// Request in flight with rows still on screen — the refresh control's spinner.
const fetching = datasetsList.isFetching;
// Epoch ms of the last successful read — drives the button's "1m ago" label.
const lastUpdatedAt = datasetsList.dataUpdatedAt;
// A 403 lands in the query's error rather than a loader's catch, so derive the no-access state from it.
const forbidden = computed(() => {
  const e: any = datasetsList.error.value;
  return forbiddenState(e) || e?.status === 403;
});
const search = ref("");

const numberedRows = useNumberedRows(datasets);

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
    header: t("aiObservability.datasets.columns.name"),
    accessorKey: "name",
    sortable: true,
    size: COL.name,
    minSize: 160,
    meta: { align: "left", flex: true },
  },
  {
    id: "description",
    header: t("aiObservability.datasets.columns.description"),
    accessorKey: "description",
    hideable: true,
    sortable: false,
    size: 280,
    meta: { align: "left" },
  },
  {
    id: "tags",
    header: t("aiObservability.datasets.columns.tags"),
    accessorKey: "tags",
    hideable: true,
    sortable: false,
    size: 240,
    meta: { align: "left" },
  },
  {
    id: "sources",
    header: t("aiObservability.datasets.columns.sources"),
    accessorKey: "sources",
    hideable: true,
    sortable: false,
    size: 300,
    meta: { align: "left" },
  },
  {
    id: "itemCount",
    header: t("aiObservability.datasets.columns.items"),
    accessorKey: "itemCount",
    hideable: true,
    sortable: true,
    size: 100,
    meta: { align: "left" },
  },
  {
    // The id predates write versions; persisted column preferences key on it.
    id: "globalVersion",
    header: t("aiObservability.datasets.columns.version"),
    accessorKey: "writeVersion",
    hideable: true,
    sortable: true,
    size: 100,
    meta: { align: "left" },
  },
  {
    id: "updatedAt",
    header: t("aiObservability.datasets.columns.updated"),
    accessorKey: "updatedAt",
    hideable: true,
    sortable: true,
    size: COL.createdAt,
    meta: { align: "left" },
  },
  {
    id: "actions",
    header: t("aiObservability.datasets.columns.actions"),
    accessorKey: "actions",
    sortable: false,
    size: 128,
    pinned: "right" as const,
    meta: { align: "center", cellClass: "actions-column", actionCount: 2 },
  },
]);

// Named handler: binding refresh straight to @click puts the MouseEvent in
// `force`.
const refreshDatasets = () => refresh(true);

async function refresh(force = true) {
  if (!orgId.value) return;
  try {
    // `force` by default: every caller here is a post-write reload or the
    // refresh control. A plain mount passes false and keeps the cached rows.
    if (force) await datasetsList.refetch();
  } catch {
    if (!forbidden.value) {
      toast({ variant: "error", message: t("aiObservability.datasets.loadError") });
    }
  }
}

// ── Create / Edit drawer (useOForm + Zod — same shell as the Queues create drawer) ──
// One drawer serves both: `editingId` (null = create) decides the mode.
const createOpen = ref(false);
const editingId = ref<string | null>(null);
// Import is create plus a CSV, so a dataset and its items arrive in one step.
const importMode = ref(false);

const form = useOForm<DatasetForm>({
  defaultValues: datasetFormDefaults(),
  schema: makeDatasetFormSchema(t, () => importMode.value),
  onSubmit: save,
});
const isSubmitting = form.useStore((s: any) => s.isSubmitting as boolean);

// Each open starts a new drawer session; a save that outlives its session must
// not close or navigate away from the drawer the user opened since.
let drawerSession = 0;

// Reset with EXPLICIT blank values, never a bare reset(): openEdit's
// `reset(row)` overwrites the form's stored defaultValues, so a bare reset()
// after an edit would reopen the drawer pre-filled with that row.
function openCreate() {
  drawerSession += 1;
  editingId.value = null;
  importMode.value = false;
  suggestedName = "";
  form.reset(datasetFormDefaults());
  createOpen.value = true;
}

function openEdit(row: LlmDataset) {
  drawerSession += 1;
  editingId.value = row.id;
  importMode.value = false;
  form.reset({
    name: row.name,
    description: row.description ?? "",
    tags: [...row.tags],
    file: null,
  });
  createOpen.value = true;
}

function openImport() {
  openCreate();
  importMode.value = true;
}

// The file name is the likeliest dataset name, but a name the user typed wins.
const pickedFile = form.useStore((s: any) => s.values.file as File | null);
let suggestedName = "";
watch(pickedFile, (file) => {
  const name = form.getFieldValue("name").trim();
  if (name ? name !== suggestedName : !file) return;
  suggestedName = file ? file.name.replace(/\.csv$/i, "") : "";
  form.setFieldValue("name", suggestedName);
});

// A name the server rejected stays marked until the name changes.
const enteredName = form.useStore((s: any) => s.values.name as string);
watch(enteredName, () => setServerFieldErrors(form, {}));

const importItems = useMutation(() => importDatasetItemsMutation(orgId.value));

// The dataset exists by the time the upload runs, so a rejected CSV is reported as
// its own failure, not as "failed to create"; the detail page's Import Items retries it.
async function importCsvInto(datasetId: string, file: File): Promise<boolean> {
  try {
    const result = await importItems.mutateAsync({ datasetId, file });
    toast({
      variant: "success",
      message: t("aiObservability.datasets.detail.csvImport.success", {
        filename: result.filename,
        imported: result.importedCount,
        skipped: result.skippedCount,
      }),
    });
    return true;
  } catch {
    toast({ variant: "error", message: t("aiObservability.datasets.import.itemsError") });
    return false;
  }
}

// Runs only after the Zod schema passes (name required; a file too when importing).
async function save(values: DatasetForm) {
  if (!orgId.value) return;
  const session = drawerSession;
  const ownsDrawer = () => session === drawerSession;
  const editId = editingId.value;
  const file = values.file;
  const payload = {
    name: values.name.trim(),
    description: values.description.trim() || null,
    tags: values.tags,
  };
  try {
    if (editId) {
      await llmDatasetsService.update(orgId.value, editId, payload);
      toast({ variant: "success", message: t("aiObservability.datasets.editSuccess") });
    } else {
      const created = await llmDatasetsService.create(orgId.value, payload);
      if (file) {
        // A successful upload invalidates the list itself; only a failed one leaves it stale.
        if (!(await importCsvInto(created.id, file))) await refresh();
        if (ownsDrawer()) {
          createOpen.value = false;
          openDetail(created);
        }
        return;
      }
      toast({ variant: "success", message: t("aiObservability.datasets.create.success") });
    }
    if (ownsDrawer()) createOpen.value = false;
    await refresh();
  } catch (e: any) {
    // Create and update answer 409 only for a name another dataset holds.
    if (e?.response?.status === 409 && ownsDrawer()) {
      setServerFieldErrors(form, { name: t("aiObservability.datasets.create.errors.nameInUse") });
      return;
    }
    toast({
      variant: "error",
      message: editId
        ? t("aiObservability.datasets.editError")
        : t("aiObservability.datasets.create.error"),
    });
  }
}

async function removeDataset(row: LlmDataset) {
  const ok = await confirm({
    title: t("aiObservability.datasets.deleteTitle"),
    messageKeypath: "aiObservability.datasets.deleteMessage",
    messageName: row.name,
    confirmLabel: t("common.delete"),
    cancelLabel: t("common.cancel"),
    confirmVariant: "destructive",
  });
  if (!ok) return;
  try {
    await llmDatasetsService.remove(orgId.value, row.id);
    toast({ variant: "success", message: t("aiObservability.datasets.deleteSuccess") });
    await refresh();
  } catch {
    toast({ variant: "error", message: t("aiObservability.datasets.deleteError") });
  }
}

// Explicitly false: onMounted passes no argument, so `refresh` would fall back
// to its force default and every visit would bypass the cache.
onMounted(() => refresh(false));
</script>
