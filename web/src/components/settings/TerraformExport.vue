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

<template>
  <OPageLayout
    :title="t('terraformExport.title')"
    :icon="TERRAFORM_ICON"
    :subtitle="subtitle"
    title-data-test="terraform-export-title"
  >
    <template #actions>
      <OToggleGroup v-model="tool" mobile-dropdown data-test="terraform-export-tool">
        <OToggleGroupItem value="terraform" size="sm" data-test="terraform-export-tool-terraform">
          <OIcon :name="TERRAFORM_ICON" size="sm" class="shrink-0" />
          {{ raw("Terraform") }}
        </OToggleGroupItem>
        <OToggleGroupItem value="tofu" size="sm" data-test="terraform-export-tool-tofu">
          <OIcon :name="opentofuIcon" size="sm" class="shrink-0" />
          {{ raw("OpenTofu") }}
        </OToggleGroupItem>
      </OToggleGroup>
      <OButton
        variant="outline"
        size="icon-sm"
        icon-left="refresh"
        :loading="counting"
        :aria-label="t('terraformExport.refresh')"
        data-test="terraform-export-refresh"
        @click="refresh"
      >
        <OTooltip :content="t('terraformExport.refresh')" />
      </OButton>
      <OButton
        variant="primary"
        size="sm"
        icon-left="download"
        :disabled="!canDownload"
        :loading="zipping"
        data-test="terraform-export-download"
        @click="download"
      >
        {{ t("terraformExport.download") }}
      </OButton>
    </template>

    <div class="flex min-h-0 flex-1 flex-col gap-4 pt-3 max-lg:overflow-y-auto">
      <TerraformStepStrip
        :types="selectedDefs.length"
        :files="hasSelection ? files.length : 0"
        :ready="ready"
        :current="step"
      />

      <div class="flex min-h-0 flex-1 gap-4 max-lg:flex-col">
        <TerraformResourcePanel
          :types="RESOURCE_TYPES"
          :states="states"
          :details="details"
          :selected="selected"
          :required="required"
          :include-dependencies="includeDependencies"
          :pick-state="pickState"
          :is-picked="isPicked"
          class="w-80 shrink-0 max-lg:h-120 max-lg:w-full"
          @select="onSelect"
          @objects="setObjects"
          @expand="expand"
          @retry="retry"
          @update:include-dependencies="includeDependencies = $event"
        />

        <section
          class="bg-surface-base border-border-default rounded-surface flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border max-lg:min-h-160"
          data-test="terraform-export-output"
        >
          <div
            class="border-border-default flex shrink-0 flex-wrap items-center justify-between gap-x-4 border-b pe-4"
          >
            <OTabs v-model="tab" dense align="left" data-test="terraform-export-tabs">
              <OTab
                name="files"
                :label="t('terraformExport.tabs.files')"
                icon="code"
                data-test="terraform-export-tab-files"
              />
              <OTab
                name="run"
                :label="t('terraformExport.tabs.run')"
                icon="terminal"
                data-test="terraform-export-tab-run"
              />
            </OTabs>
            <div
              v-if="hasSelection"
              class="text-text-secondary flex items-center gap-2 py-2 text-xs tabular-nums"
              data-test="terraform-export-summary"
            >
              <span v-if="blockedDefs.length" class="text-status-error-text">{{
                t("terraformExport.blocked.short")
              }}</span>
              <template v-else-if="!ready">
                <OSpinner size="xs" instant />
                <span>{{ t("terraformExport.summary.preparing") }}</span>
              </template>
              <template v-else>
                <span>{{
                  t("terraformExport.summary.resources", { count: resourceCount }, resourceCount)
                }}</span>
                <span aria-hidden="true">·</span>
                <span>{{
                  t(
                    "terraformExport.summary.types",
                    { count: selectedDefs.length },
                    selectedDefs.length,
                  )
                }}</span>
                <span aria-hidden="true">·</span>
                <span>{{
                  t("terraformExport.summary.files", { count: files.length }, files.length)
                }}</span>
                <span aria-hidden="true">·</span>
                <span data-test="terraform-export-zip-size">{{
                  zipSize === null
                    ? t("terraformExport.summary.zipPending")
                    : t("terraformExport.summary.zip", { size: raw(formatBytes(zipSize)) })
                }}</span>
              </template>
            </div>
          </div>

          <OEmptyState
            v-if="noneAvailable"
            size="block"
            illustration="lock"
            :title="t('terraformExport.noneAvailable.title')"
            :description="t('terraformExport.noneAvailable.body')"
            class="flex-1"
            data-test="terraform-export-none-available"
          />
          <OEmptyState
            v-else-if="!hasSelection"
            size="block"
            illustration="box"
            :title="t('terraformExport.empty.title')"
            :description="t('terraformExport.empty.body')"
            class="flex-1"
            data-test="terraform-export-no-selection"
          />
          <OEmptyState
            v-else-if="blockedDefs.length"
            size="block"
            variant="error"
            illustration="box"
            :title="t('terraformExport.blocked.title')"
            :description="t('terraformExport.blocked.body', { types: blockedNames })"
            class="flex-1"
            data-test="terraform-export-blocked"
          />
          <template v-else-if="tab === 'files'">
            <div
              v-if="!ready"
              class="flex min-h-0 flex-1"
              :aria-label="t('terraformExport.loadingFiles')"
              aria-busy="true"
              data-test="terraform-export-files-loading"
            >
              <div class="border-border-default flex w-64 shrink-0 flex-col gap-2 border-e p-3">
                <OSkeleton
                  v-for="n in 7"
                  :key="n"
                  type="text"
                  class="h-4"
                  :style="{ width: `${50 + ((n * 37) % 45)}%` }"
                />
              </div>
              <div class="flex flex-1 flex-col gap-2 p-4">
                <OSkeleton
                  v-for="n in 12"
                  :key="n"
                  type="text"
                  class="h-3.5"
                  :style="{ width: `${30 + ((n * 53) % 65)}%` }"
                />
              </div>
            </div>
            <div v-else class="flex min-h-0 flex-1 max-md:flex-col">
              <TerraformFileTree
                :root="projectDir"
                :nodes="tree"
                :selected="activeFile?.path ?? ''"
                class="border-border-default w-64 shrink-0 border-e max-md:max-h-60 max-md:w-full max-md:border-e-0 max-md:border-b"
                @select="selectedPath = $event"
              />
              <div class="flex min-h-0 min-w-0 flex-1 flex-col p-3">
                <OCodeBlock
                  v-if="activeFile"
                  :code="activeFile.content"
                  :lang="languageOf(activeFile.path)"
                  chrome="editor"
                  :filename="`${projectDir}/${activeFile.path}`"
                  line-numbers
                  :scroll-label="t('terraformExport.fileContents', { file: raw(activeFile.path) })"
                  class="my-0! flex min-h-0 flex-1 flex-col [&_.o2-code-pre]:min-h-0 [&_.o2-code-pre]:flex-1 [&_.o2-code-pre]:overflow-auto"
                  data-test="terraform-export-code"
                >
                  <template #actions>
                    <OButton
                      variant="ghost"
                      size="icon-xs"
                      icon-left="file-download"
                      :aria-label="t('terraformExport.downloadFile')"
                      data-test="terraform-export-download-file"
                      @click="downloadActive"
                    >
                      <OTooltip :content="t('terraformExport.downloadFile')" side="top" />
                    </OButton>
                  </template>
                </OCodeBlock>
              </div>
            </div>
          </template>
          <TerraformRunSteps
            v-else
            :tool="tool"
            :resources="resourceCount"
            :variables="variables"
            :reviews="project.reviews"
            class="flex-1"
          />
        </section>
      </div>
    </div>
  </OPageLayout>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useStore } from "vuex";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import opentofuLogo from "@/assets/images/common/opentofu.svg";
import opentofuLogoDark from "@/assets/images/common/opentofu_dark.svg";
import terraformLogo from "@/assets/images/common/terraform.svg";
import { useTheme } from "@/composables/useTheme";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import TerraformFileTree from "./terraformExport/TerraformFileTree.vue";
import TerraformResourcePanel from "./terraformExport/TerraformResourcePanel.vue";
import TerraformRunSteps from "./terraformExport/TerraformRunSteps.vue";
import TerraformStepStrip, { type ExportStep } from "./terraformExport/TerraformStepStrip.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import { useTerraformInventory } from "@/composables/terraformExport/useTerraformInventory";
import productAnalytics from "@/services/product_analytics";
import { raw, useI18nTyped } from "@/types/i18n";
import { downloadFile } from "@/utils/dom";
import { formatBytes } from "@/utils/formatters";
import { buildProjectZip } from "@/utils/terraformExport/buildZip";
import { buildFileTree, languageOf } from "@/utils/terraformExport/fileTree";
import {
  buildProject,
  projectDirName,
  type IacTool,
  type ProjectSection,
} from "@/utils/terraformExport/generateProject";
import { RESOURCE_TYPES, type ResourceTypeDef } from "@/utils/terraformExport/resourceTypes";

const ZIP_SIZE_DEBOUNCE_MS = 400;
// OIcon renders an `img:` name as an image; the header's icon prop is typed to registry names only.
const TERRAFORM_ICON = `img:${terraformLogo}` as IconName;

const { t } = useI18nTyped();
const store = useStore();
const { isDark } = useTheme();
// The amber-only OpenTofu mark washes out on light surfaces, as IacRegistryLinks notes.
const opentofuIcon = computed(() => `img:${isDark.value ? opentofuLogoDark : opentofuLogo}`);
const org = useOrgId();

const {
  states,
  details,
  selected,
  required,
  includeDependencies,
  load,
  reset,
  retry,
  expand,
  setSelected,
  setObjects,
  pickState,
  isPicked,
  counting,
} = useTerraformInventory(org, () => store.state.zoConfig);

const tool = ref<IacTool>("terraform");
const tab = ref<"files" | "run">("files");
const selectedPath = ref("providers.tf");
const zipping = ref(false);
const zipSize = ref<number | null>(null);

const subtitle = computed(() =>
  t("terraformExport.subtitle", {
    org: store.state.selectedOrganization?.label ?? org.value,
    terraform: raw("Terraform"),
    opentofu: raw("OpenTofu"),
  }),
);

// The provider needs an absolute URL; a dev build can report a bare "/".
const endpoint = computed(() =>
  new URL(store.state.API_ENDPOINT || "/", window.location.origin).href.replace(/\/+$/, ""),
);

const selectedDefs = computed(() => RESOURCE_TYPES.filter((def) => selected.value.has(def.type)));
const hasSelection = computed(() => selectedDefs.value.length > 0 || pickedDefs.value.length > 0);

const ready = computed(
  () =>
    hasSelection.value &&
    selectedDefs.value.every((def) => details.value[def.type]?.status === "ready") &&
    blockedDefs.value.length === 0 &&
    pendingDefs.value.length === 0,
);

const pickedDefs = computed(() => RESOURCE_TYPES.filter((def) => pickState(def.type).picked > 0));

/** Picked types that settled without reaching the export: a failed read, or no access any more. */
const blockedDefs = computed(() =>
  pickedDefs.value.filter((def) => {
    const detail = details.value[def.type]?.status;
    if (detail === "error") return true;
    // A type still counting or listing, as during every refresh, is pending rather than blocked.
    if (detail === "loading" || states[def.type]?.status === "loading") return false;
    return !selected.value.has(def.type);
  }),
);

/** Picked types still on their way into the export. */
const pendingDefs = computed(() =>
  pickedDefs.value.filter(
    (def) => !selected.value.has(def.type) && !blockedDefs.value.includes(def),
  ),
);

const blockedNames = computed(() =>
  raw(blockedDefs.value.map((def) => String(t(def.labelKey))).join(", ")),
);

const noneAvailable = computed(() =>
  RESOURCE_TYPES.every((def) => states[def.type]?.status === "unavailable"),
);

// One section object per completed DetailState, so reads of another type leave the project alone.
const sectionCache = new WeakMap<object, ProjectSection>();

const sections = computed<ProjectSection[]>((previous) => {
  const next = selectedDefs.value.flatMap((def) => {
    const state = states[def.type];
    const detail = details.value[def.type];
    if (state?.status !== "ready" || !state.items || detail?.status !== "ready") return [];
    let section = sectionCache.get(detail);
    if (!section || section.def !== def) {
      // Only the exported objects: picks plus, with dependencies on, what they reference.
      section = {
        def,
        items: state.items.filter((item) => detail.objects.has(item.id)),
        objects: detail.objects,
      };
      sectionCache.set(detail, section);
    }
    return [section];
  });
  const same = previous?.length === next.length && next.every((s, i) => s === previous[i]);
  return same ? previous! : next;
});

const resourceCount = computed(() => sections.value.reduce((sum, s) => sum + s.items.length, 0));

const projectDir = computed(() => projectDirName(org.value));

const project = computed(() =>
  buildProject({
    org: org.value,
    endpoint: endpoint.value,
    tool: tool.value,
    sections: sections.value,
  }),
);

const files = computed(() => project.value.files);
const variables = computed(() => project.value.variables);
const tree = computed(() => buildFileTree(files.value));

const activeFile = computed(
  () => files.value.find((file) => file.path === selectedPath.value) ?? files.value[0],
);

const canDownload = computed(() => ready.value && !zipping.value);

const step = computed<ExportStep>(() =>
  tab.value === "run" ? "run" : hasSelection.value ? "review" : "select",
);

const onSelect = (defs: readonly ResourceTypeDef[], value: boolean) =>
  void setSelected(defs, value);

const refresh = () => load(true);

const downloadActive = () => {
  const file = activeFile.value;
  if (!file) return;
  downloadFile(file.path.split("/").pop()!, file.content, "text/plain");
};

const download = async () => {
  zipping.value = true;
  try {
    const blob = await buildProjectZip(projectDir.value, files.value);
    downloadFile(`${projectDir.value}.zip`, blob, "application/zip");
    productAnalytics.track("terraform_export_downloaded", {
      tool: tool.value,
      types: selectedDefs.value.length,
      count: resourceCount.value,
    });
  } catch {
    toast({ variant: "error", message: t("terraformExport.downloadFailed") });
  } finally {
    zipping.value = false;
  }
};

let sizeTimer: ReturnType<typeof setTimeout> | undefined;

// The summary shows the real compressed size, measured once the files stop changing.
watch(
  files,
  (next) => {
    zipSize.value = null;
    clearTimeout(sizeTimer);
    if (!ready.value) return;
    sizeTimer = setTimeout(async () => {
      const blob = await buildProjectZip(projectDir.value, next);
      if (files.value === next) zipSize.value = blob.size;
    }, ZIP_SIZE_DEBOUNCE_MS);
  },
  { immediate: true },
);

onBeforeUnmount(() => clearTimeout(sizeTimer));

watch(org, (next, prev) => {
  if (!next || next === prev) return;
  reset();
  void load();
});

onMounted(() => {
  productAnalytics.track("terraform_export_opened");
  if (org.value) void load();
});
</script>
