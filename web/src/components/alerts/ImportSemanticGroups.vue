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
  <BaseImport
    ref="baseImportRef"
    :title="t('correlation.importSemanticGroups.title')"
    test-prefix="semantic-groups"
    :is-importing="isImporting"
    :show-splitter="false"
    container-class="h-[calc(100vh-var(--navbar-height))]!"
    @back="handleBack"
    @cancel="handleBack"
    @import="handleImport"
    @update:jsonArray="handleJsonUpdate"
  >
    <!-- Full-width content for diff view -->
    <template #full-width-content>
      <div class="flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden p-2">
        <!-- Compact Header with File Upload -->
        <div class="bg-card-glass-bg mb-2 p-2">
          <div class="flex items-center">
            <div class="col-md-8 w-full">
              <OFile
                v-model="jsonFile"
                :label="t('correlation.importSemanticGroups.selectJsonFile')"
                accept=".json"
                :validate="validateSemanticGroupsFile"
                @update:model-value="loadFile"
                @clear="clearFile"
                data-test="semantic-groups-import-file"
              />
            </div>
            <div v-if="diffData" class="col-md-4 w-full ps-2 text-right">
              <OButton
                variant="primary"
                size="sm"
                @click="applyChanges"
                :disable="!hasSelectedChanges"
                :loading="isApplying"
                >{{ t("correlation.importSemanticGroups.applyChanges") }}</OButton
              >
            </div>
          </div>
        </div>

        <!-- Diff Preview Section with Scrollable Content -->
        <div v-if="diffData" class="flex h-full flex-col overflow-hidden">
          <!-- Compact Summary Bar -->
          <div class="bg-card-glass-bg mb-2 p-2">
            <div class="flex items-center gap-2">
              <div class="col-auto">
                <OTag type="diffCategory" value="new" class="text-sm!">
                  <strong class="text-sm">{{ diffData.additions.length }}</strong
                  >&nbsp;{{ t("correlation.importSemanticGroups.new") }}
                </OTag>
              </div>
              <div class="col-auto">
                <OTag type="diffCategory" value="modified" class="text-sm!">
                  <strong class="text-sm">{{ diffData.modifications.length }}</strong
                  >&nbsp;{{ t("correlation.importSemanticGroups.modified") }}
                </OTag>
              </div>
              <div class="col-auto">
                <OTag type="diffCategory" value="unchanged" class="text-sm!">
                  {{ diffData.unchanged.length }}
                  {{ t("correlation.importSemanticGroups.unchanged") }}
                </OTag>
              </div>
              <div class="flex flex-col">
                <OButtonGroup class="float-right">
                  <OButton variant="ghost-primary" size="xs" @click="selectAllAdditions">{{
                    t("correlation.importSemanticGroups.selectAllNew")
                  }}</OButton>
                  <OButton variant="ghost-warning" size="xs" @click="selectAllModifications">{{
                    t("correlation.importSemanticGroups.selectAllModified")
                  }}</OButton>
                  <OButton variant="ghost-muted" size="xs" @click="deselectAll">{{
                    t("correlation.importSemanticGroups.clearAll")
                  }}</OButton>
                </OButtonGroup>
              </div>
            </div>
          </div>

          <!-- Scrollable Groups Container -->
          <div
            class="bg-card-glass-bg groups-scroll-container flex-1 overflow-x-hidden overflow-y-auto p-2"
          >
            <!-- Additions -->
            <div v-if="diffData.additions.length > 0" class="mb-2">
              <div
                class="border-separator text-status-positive mb-1 border-b p-1 text-sm font-semibold"
              >
                <OIcon name="add-circle" size="sm" />
                {{ t("correlation.importSemanticGroups.new") }} ({{ selectedAdditions.length }}/{{
                  diffData.additions.length
                }})
              </div>
              <ul class="divide-border rounded-default mb-0 flex flex-col divide-y border">
                <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- the checkbox inside toggles the row from the keyboard; the row click is a mouse shortcut -->
                <li
                  v-for="group in diffData.additions"
                  :key="group.id"
                  data-test="semantic-groups-addition-item"
                  class="compact-item hover:bg-muted/50 flex min-h-11 cursor-pointer items-start gap-2 px-2 py-1"
                  @click="toggleAddition(group.id)"
                >
                  <div class="flex shrink-0 items-start pt-1">
                    <OCheckbox
                      :model-value="selectedAdditions.includes(group.id)"
                      :aria-label="raw(group.display)"
                      @update:model-value="toggleAddition(group.id)"
                    />
                  </div>
                  <div class="flex min-w-0 flex-1 flex-col px-2">
                    <span class="text-compact font-medium">{{ group.display }}</span>
                    <OTruncatedText class="text-2xs text-muted-foreground block">
                      {{ group.id }} • {{ group.fields.length }}
                      {{ t("correlation.importSemanticGroups.fields") }}
                      <OTag
                        v-if="group.normalize"
                        type="normalizeState"
                        value="true"
                        class="ms-1"
                      />
                    </OTruncatedText>
                  </div>
                  <div class="ms-auto flex shrink-0 items-center">
                    <OButton
                      :aria-label="t('common.view')"
                      variant="ghost"
                      size="icon-circle-sm"
                      @click.stop="viewGroup(group)"
                    >
                      <OIcon name="visibility" size="sm" />
                    </OButton>
                  </div>
                </li>
              </ul>
            </div>

            <!-- Modifications -->
            <div v-if="diffData.modifications.length > 0" class="mb-2">
              <div
                class="border-separator text-status-warning-text mb-1 border-b p-1 text-sm font-semibold"
              >
                <OIcon name="edit" size="sm" />
                {{ t("correlation.importSemanticGroups.modified") }} ({{
                  selectedModifications.length
                }}/{{ diffData.modifications.length }})
              </div>
              <ul class="divide-border rounded-default mb-0 flex flex-col divide-y border">
                <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- the checkbox inside toggles the row from the keyboard; the row click is a mouse shortcut -->
                <li
                  v-for="mod in diffData.modifications"
                  :key="mod.proposed.id"
                  data-test="semantic-groups-modification-item"
                  class="compact-item hover:bg-muted/50 flex min-h-11 cursor-pointer items-start gap-2 px-2 py-1"
                  @click="toggleModification(mod.proposed.id)"
                >
                  <div class="flex shrink-0 items-start pt-1">
                    <OCheckbox
                      :model-value="selectedModifications.includes(mod.proposed.id)"
                      :aria-label="raw(mod.proposed.display)"
                      @update:model-value="toggleModification(mod.proposed.id)"
                    />
                  </div>
                  <div class="flex min-w-0 flex-1 flex-col px-2">
                    <span class="text-compact font-medium">{{ mod.proposed.display }}</span>
                    <OTruncatedText class="text-2xs text-muted-foreground block">
                      {{ mod.proposed.id }} • {{ mod.current.fields.length }}
                      {{ t("correlation.importSemanticGroups.fieldsChangeArrow") }}
                      {{ mod.proposed.fields.length }}
                      {{ t("correlation.importSemanticGroups.fields") }}
                    </OTruncatedText>
                  </div>
                  <div class="ms-auto flex shrink-0 items-center">
                    <OButton
                      :aria-label="t('common.compare')"
                      variant="ghost"
                      size="icon-circle-sm"
                      @click.stop="viewModification(mod)"
                    >
                      <OIcon name="compare" size="sm" />
                    </OButton>
                  </div>
                </li>
              </ul>
            </div>

            <!-- Unchanged (Collapsed) -->
            <div v-if="diffData.unchanged.length > 0">
              <OCollapsible
                v-model="unchangedOpen"
                :label="t('common.unchangedCount', { count: diffData.unchanged.length })"
                icon="check-circle"
              >
                <ul class="divide-border rounded-default mb-0 flex flex-col divide-y border">
                  <li
                    v-for="group in diffData.unchanged"
                    :key="group.id"
                    class="compact-item flex min-h-11 items-center gap-2 px-2 py-1"
                  >
                    <div class="flex min-w-0 flex-1 flex-col px-2">
                      <span class="text-compact">{{ group.display }}</span>
                      <span class="text-2xs text-muted-foreground block"
                        >{{ group.id }} • {{ group.fields.length }}
                        {{ t("correlation.importSemanticGroups.fields") }}</span
                      >
                    </div>
                  </li>
                </ul>
              </OCollapsible>
            </div>
          </div>
        </div>

        <!-- No Diff State -->
        <div v-else-if="!isImporting && !diffData" class="bg-card-glass-bg p-4 text-center">
          <div class="text-text-muted mb-2 text-xl font-semibold">
            {{ t("correlation.importSemanticGroups.uploadPrompt") }}
          </div>
          <div class="text-text-secondary text-sm">
            {{ t("correlation.importSemanticGroups.uploadHint") }}
          </div>
        </div>
      </div>
    </template>
  </BaseImport>

  <!-- Group Details Dialog -->
  <ODialog
    data-test="import-semantic-groups-group-dialog"
    v-model:open="showGroupDialog"
    size="md"
    :title="raw(selectedGroup?.display)"
    :sub-title="t('common.idPrefix', { id: selectedGroup?.id })"
    :primary-button-label="t('common.close')"
    @click:primary="showGroupDialog = false"
  >
    <div>
      <div class="mb-2 text-sm font-medium">
        {{ t("correlation.importSemanticGroups.fieldsHeading") }} ({{
          selectedGroup?.fields.length
        }})
      </div>
      <OTag
        v-for="field in selectedGroup?.fields"
        :key="field"
        type="fieldNameChip"
        value="highlight"
        class="m-1"
      >
        {{ field }}
      </OTag>
      <div class="mt-3">
        <OTag type="normalizeState" :value="!!selectedGroup?.normalize" />
      </div>
    </div>
  </ODialog>

  <!-- Modification Comparison Dialog -->
  <ODialog
    data-test="import-semantic-groups-modification-dialog"
    v-model:open="showModificationDialog"
    size="lg"
    :title="raw(selectedModification?.proposed.display)"
    :sub-title="t('correlation.importSemanticGroups.compareChanges')"
    :primary-button-label="t('common.close')"
    @click:primary="showModificationDialog = false"
  >
    <div class="flex gap-3">
      <div class="w-1/2">
        <div class="text-status-error-text mb-2 text-sm font-medium">
          {{ t("correlation.importSemanticGroups.current") }}
        </div>
        <div class="mb-1 text-xs">
          {{ selectedModification?.current.fields.length }}
          {{ t("correlation.importSemanticGroups.fields") }}
        </div>
        <div
          class="field-chips-container bg-surface-base rounded-default max-h-62.5 overflow-y-auto p-2"
        >
          <OTag
            v-for="field in selectedModification?.current.fields"
            :key="`current-${field}`"
            type="fieldNameChip"
            value="muted"
            class="m-1"
          >
            {{ field }}
          </OTag>
        </div>
      </div>
      <div class="w-1/2">
        <div class="text-status-positive mb-2 text-sm font-medium">
          {{ t("correlation.importSemanticGroups.proposed") }}
        </div>
        <div class="mb-1 text-xs">
          {{ selectedModification?.proposed.fields.length }}
          {{ t("correlation.importSemanticGroups.fields") }}
        </div>
        <div
          class="field-chips-container bg-surface-base rounded-default max-h-62.5 overflow-y-auto p-2"
        >
          <OTag
            v-for="field in selectedModification?.proposed.fields"
            :key="`proposed-${field}`"
            type="fieldDiffStatus"
            :value="isNewField(field) ? 'new' : 'existing'"
            class="m-1"
          >
            {{ field }}
            <template #trailing>
              <OIcon v-if="isNewField(field)" name="add" size="xs" class="ms-1" />
            </template>
          </OTag>
        </div>
      </div>
    </div>
  </ODialog>
</template>

<script lang="ts" setup>
import { ref, computed } from "vue";
import OButtonGroup from "@/lib/core/Button/OButtonGroup.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OFile from "@/lib/forms/File/OFile.vue";
import type { FileValue } from "@/lib/forms/File/OFile.types";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import BaseImport from "@/components/common/BaseImport.vue";
import { createSemanticGroupsFileValidator } from "@/components/alerts/semanticGroupsFile";
import alertsService from "@/services/alerts";
import { queryClient } from "@/composables/query/queryClient";
import { serviceStreamKeys } from "@/services/service_streams.querykeys";
import { clearCorrelationAnswers } from "@/utils/identityConfig";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { raw, useI18nTyped } from "@/types/i18n";
import analytics from "@/services/product_analytics";

interface SemanticGroup {
  id: string;
  display: string;
  fields: string[];
  normalize: boolean;
}

interface SemanticGroupModification {
  current: SemanticGroup;
  proposed: SemanticGroup;
}

interface SemanticGroupDiff {
  additions: SemanticGroup[];
  modifications: SemanticGroupModification[];
  unchanged: SemanticGroup[];
}

const { t } = useI18nTyped();
const validateSemanticGroupsFile = createSemanticGroupsFileValidator(t);
const router = useRouter();
const store = useStore();

const jsonFile = ref<File | null>(null);
const importedGroups = ref<SemanticGroup[]>([]);
const diffData = ref<SemanticGroupDiff | null>(null);
const selectedAdditions = ref<string[]>([]);
const selectedModifications = ref<string[]>([]);
const isImporting = ref(false);
const unchangedOpen = ref(false);
const isApplying = ref(false);
const showGroupDialog = ref(false);
const showModificationDialog = ref(false);
const selectedGroup = ref<SemanticGroup | null>(null);
const selectedModification = ref<SemanticGroupModification | null>(null);

const hasSelectedChanges = computed(() => {
  return selectedAdditions.value.length > 0 || selectedModifications.value.length > 0;
});

const loadFile = async (value: FileValue) => {
  // Single-file input; take the first file when the model yields an array.
  const file = Array.isArray(value) ? value[0] : value;
  // A refused or removed file leaves no value; the previous file's diff must not stay applicable.
  if (!file) {
    clearFile();
    return;
  }

  isImporting.value = true;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const groups = Array.isArray(parsed) ? parsed : [parsed];

    // Validate groups
    for (const group of groups) {
      if (!group.id || !group.display || !Array.isArray(group.fields)) {
        throw new Error(t("alerts.import.invalidSemanticGroupFormat"));
      }
    }

    importedGroups.value = groups;
    await previewDiff(groups);
  } catch (error: any) {
    toast({
      message: t("toastMessages.alerts.failedToParseJson", { error: error.message }),
      variant: "error",
    });
    clearFile();
  } finally {
    isImporting.value = false;
  }
};

const clearFile = () => {
  jsonFile.value = null;
  importedGroups.value = [];
  diffData.value = null;
  selectedAdditions.value = [];
  selectedModifications.value = [];
};

const previewDiff = async (groups: SemanticGroup[]) => {
  try {
    const org = store.state.selectedOrganization.identifier;
    const response = await alertsService.previewSemanticGroupsDiff(org, groups);
    diffData.value = response.data;

    // Auto-select all additions and modifications
    selectedAdditions.value = response.data.additions.map((g: SemanticGroup) => g.id);
    selectedModifications.value = response.data.modifications.map(
      (m: SemanticGroupModification) => m.proposed.id,
    );
  } catch (error: any) {
    toast({
      message: t("toastMessages.alerts.failedToPreviewChanges", {
        error: error.response?.data?.error || error.message,
      }),
      variant: "error",
    });
  }
};

const selectAllAdditions = () => {
  if (!diffData.value) return;
  selectedAdditions.value = diffData.value.additions.map((g) => g.id);
};

const selectAllModifications = () => {
  if (!diffData.value) return;
  selectedModifications.value = diffData.value.modifications.map((m) => m.proposed.id);
};

const deselectAll = () => {
  selectedAdditions.value = [];
  selectedModifications.value = [];
};

const toggleAddition = (id: string) => {
  const index = selectedAdditions.value.indexOf(id);
  if (index > -1) {
    selectedAdditions.value.splice(index, 1);
  } else {
    selectedAdditions.value.push(id);
  }
};

const toggleModification = (id: string) => {
  const index = selectedModifications.value.indexOf(id);
  if (index > -1) {
    selectedModifications.value.splice(index, 1);
  } else {
    selectedModifications.value.push(id);
  }
};

const viewGroup = (group: SemanticGroup) => {
  selectedGroup.value = group;
  showGroupDialog.value = true;
};

const viewModification = (mod: SemanticGroupModification) => {
  selectedModification.value = mod;
  showModificationDialog.value = true;
};

const isNewField = (field: string) => {
  if (!selectedModification.value) return false;
  return !selectedModification.value.current.fields.includes(field);
};

const applyChanges = async () => {
  if (!diffData.value || !hasSelectedChanges.value) return;

  isApplying.value = true;
  try {
    // Build the final groups list
    const finalGroups: SemanticGroup[] = [];

    // Add selected additions
    const selectedAdditionGroups = diffData.value.additions.filter((g) =>
      selectedAdditions.value.includes(g.id),
    );
    finalGroups.push(...selectedAdditionGroups);

    // Add selected modifications
    const selectedModificationGroups = diffData.value.modifications
      .filter((m) => selectedModifications.value.includes(m.proposed.id))
      .map((m) => m.proposed);
    finalGroups.push(...selectedModificationGroups);

    // Add unchanged groups
    finalGroups.push(...diffData.value.unchanged);

    // Add unselected current groups (keep them as-is)
    const unselectedModifications = diffData.value.modifications
      .filter((m) => !selectedModifications.value.includes(m.proposed.id))
      .map((m) => m.current);
    finalGroups.push(...unselectedModifications);

    // Save to backend
    const org = store.state.selectedOrganization.identifier;
    await alertsService.saveSemanticGroups(org, finalGroups);
    // The groups are cached, and dimension analytics is computed from them.
    clearCorrelationAnswers(org);
    void queryClient.invalidateQueries({ queryKey: serviceStreamKeys.all(org) });
    analytics.track("semantic_groups_imported", {
      added: selectedAdditionGroups.length,
      modified: selectedModificationGroups.length,
    });

    toast({
      message: t("toastMessages.alerts.successfullyAppliedChanges", {
        count: selectedAdditions.value.length + selectedModifications.value.length,
      }),
      variant: "success",
    });

    // Go back
    handleBack();
  } catch (error: any) {
    toast({
      message: t("toastMessages.alerts.failedToSaveChanges", {
        error: error.response?.data?.error || error.message,
      }),
      variant: "error",
    });
  } finally {
    isApplying.value = false;
  }
};

const handleBack = () => {
  router.back();
};

const handleImport = () => {
  // This is handled by the file upload
};

const handleJsonUpdate = async (jsonArray: any[]) => {
  if (!jsonArray || jsonArray.length === 0) return;

  isImporting.value = true;
  try {
    // Validate groups
    for (const group of jsonArray) {
      if (!group.id || !group.display || !Array.isArray(group.fields)) {
        throw new Error(t("alerts.import.invalidSemanticGroupFormat"));
      }
    }

    importedGroups.value = jsonArray;
    await previewDiff(jsonArray);
  } catch (error: any) {
    toast({
      message: t("toastMessages.alerts.invalidJson", { error: error.message }),
      variant: "error",
    });
  } finally {
    isImporting.value = false;
  }
};
</script>

<style scoped>
/* keep(scrollbar): ::-webkit-scrollbar pseudo-elements aren't expressible as utilities */
.groups-scroll-container::-webkit-scrollbar {
  width: 0.5rem;
}

.groups-scroll-container::-webkit-scrollbar-track {
  background: var(--color-surface-base);
}

.groups-scroll-container::-webkit-scrollbar-thumb {
  background: var(--color-accent);
  border-radius: 0.25rem;
}

.groups-scroll-container::-webkit-scrollbar-thumb:hover {
  background: var(--color-accent);
}

.field-chips-container::-webkit-scrollbar {
  width: 0.375rem;
}

.field-chips-container::-webkit-scrollbar-track {
  background: var(--color-surface-base);
}

.field-chips-container::-webkit-scrollbar-thumb {
  background: var(--color-accent);
  border-radius: 0.1875rem;
}
</style>
