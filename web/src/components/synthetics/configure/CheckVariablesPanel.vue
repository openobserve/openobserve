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

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { BrowserCheck, BrowserStep } from "@/types/synthetics";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { getUUID } from "@/utils/uuid";
import SyntheticsInheritedVariables from "@/components/synthetics/variables/SyntheticsInheritedVariables.vue";
import PromoteCheckVariableDialog from "@/components/synthetics/variables/PromoteCheckVariableDialog.vue";
import { useSharedVariables } from "@/components/synthetics/variables/useSharedVariables";
import { isKept, setReplaced, slotKey } from "@/utils/synthetics/writeOnly";
import {
  RESOLVED_VARIABLE_CAP,
  buildResolvedGrouped,
  coverageGaps,
  inheritedUnion,
} from "@/components/synthetics/variables/resolved";

type CheckVariable = NonNullable<BrowserCheck["variables"]>[number];

const props = defineProps<{
  check: BrowserCheck;
  checkId?: string;
  /** The check as last loaded or saved; promote acts on the stored copy. */
  saved?: BrowserCheck | null;
  /** Referenced checks' steps by id; absent means none loaded, so a subtest counts no usage yet. */
  childJourneys?: Map<string, { steps: BrowserStep[] }>;
}>();
const emit = defineEmits<{
  "update:check": [value: BrowserCheck];
  promoted: [name: string];
  close: [];
}>();

const { t } = useI18nTyped();

const variables = computed(() => props.check.variables ?? []);

// ── Usage — exact {{name}} token match over each step's value and locators ──

function stepUsesToken(step: BrowserStep, token: string): boolean {
  if (step.value?.includes(token) || step.selector?.includes(token)) return true;
  return (step.locator?.candidates ?? []).some(
    (c) => c.value.includes(token) || (c.from ?? []).some((p) => p.value.includes(token)),
  );
}

/** A subtest step's usage lives on the referenced check's steps, not the reference row. */
function stepsToScan(): BrowserStep[] {
  return props.check.journey.flatMap((step) =>
    step.action === "subtest"
      ? (props.childJourneys?.get(step.subtest?.id ?? "")?.steps ?? [])
      : [step],
  );
}

function usageCount(name: string): number {
  const trimmed = name.trim();
  if (!trimmed) return 0;
  const token = `{{${trimmed}}}`;
  return stepsToScan().filter((step) => stepUsesToken(step, token)).length;
}

const usageCounts = computed(() => variables.value.map((v) => usageCount(v.name)));

// ── Resolution — the union of every selected environment plus globals ──────

const {
  environments: sharedEnvironments,
  globals: sharedGlobals,
  refresh: fetchShared,
} = useSharedVariables();

onMounted(fetchShared);

const grouped = computed(() =>
  buildResolvedGrouped(
    sharedEnvironments.value,
    sharedGlobals.value,
    props.check.environments ?? [],
    variables.value,
  ),
);

const gaps = computed(() => coverageGaps(grouped.value));

const localNames = computed(() => new Set(variables.value.map((v) => v.name.trim())));
const unionRows = computed(() => inheritedUnion(grouped.value, localNames.value));
const unionNames = computed(() => new Set(unionRows.value.map((row) => row.name)));
const environmentNames = computed(() => grouped.value.environments.filter((env) => env !== ""));

/** Distinct resolved names across local and inherited — a shadowed name counts once. */
const headerCount = computed(() => new Set([...localNames.value, ...unionNames.value]).size);

function localValueTooltip(variable: CheckVariable): I18nText {
  if (variable.secure) return raw(`${variable.name}: ••••••`);
  if (!variable.value) {
    return t("synthetics.variablesPanel.valueTooltipEmpty", { name: variable.name });
  }
  return raw(`${variable.name}: ${variable.value}`);
}
const headerCountText = computed<I18nText>(() =>
  headerCount.value >= RESOLVED_VARIABLE_CAP - 10
    ? t("synthetics.variablesPanel.countOfCap", {
        count: headerCount.value,
        cap: RESOLVED_VARIABLE_CAP,
      })
    : raw(String(headerCount.value)),
);

// ── Edit / add — one open form at a time; opening either closes the other ──

const editingIndex = ref<number | null>(null);
const adding = ref(false);
const draft = ref<{ name: string; value: string; secure: boolean }>({
  name: "",
  value: "",
  secure: false,
});
/** The empty-name error only appears after a Save/Add attempt, so a freshly
 *  opened form doesn't start red. */
const attempted = ref(false);

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const draftNameError = computed<I18nText | undefined>(() => {
  const name = draft.value.name.trim();
  if (!name) {
    return attempted.value ? t("synthetics.variablesPanel.nameRequired") : undefined;
  }
  if (!NAME_PATTERN.test(name)) return t("synthetics.variablesPanel.nameInvalid");
  const duplicate = variables.value.some(
    (v, i) => i !== editingIndex.value && v.name.trim() === name,
  );
  if (duplicate) return t("synthetics.variablesPanel.nameDuplicate");
  return undefined;
});

/** Key of the server-held value behind the row being edited, if it is still kept. */
const editingKeptKey = computed(() => {
  if (editingIndex.value === null) return null;
  const v = variables.value[editingIndex.value];
  const key = v ? slotKey.variable(v.name) : "";
  return v && isKept(props.check, key) ? key : null;
});

/** A kept secure value can't be renamed or made readable without typing it again. */
const draftValueError = computed<I18nText | undefined>(() => {
  if (!editingKeptKey.value || draft.value.value) return undefined;
  const original = variables.value[editingIndex.value!];
  if (!draft.value.secure) return t("secrets.checkFields.secureOffNeedsValue");
  if (original && draft.value.name.trim() !== original.name.trim()) {
    return t("secrets.checkFields.renameNeedsValue");
  }
  return undefined;
});

const isDraftValid = computed(() => {
  const name = draft.value.name.trim();
  return (
    !!name &&
    NAME_PATTERN.test(name) &&
    !draftValueError.value &&
    !variables.value.some((v, i) => i !== editingIndex.value && v.name.trim() === name)
  );
});

/** The add form renders at the end of the list, which can be off-screen. */
const addFormRef = ref<HTMLElement | null>(null);

function openAdd(name = "") {
  // Re-opening while the form is already up (its pinned button stays reachable
  // after the form scrolls away) only scrolls back to it — resetting would
  // discard whatever the author has typed.
  if (!adding.value) {
    editingIndex.value = null;
    adding.value = true;
    attempted.value = false;
    draft.value = { name, value: "", secure: false };
  }
  nextTick(() => {
    addFormRef.value?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  });
}

/** The script variables panel opens the add form prefilled with a name the script reads. */
defineExpose({ openAdd });

function openEdit(index: number) {
  const variable = variables.value[index];
  if (!variable) return;
  adding.value = false;
  editingIndex.value = index;
  attempted.value = false;
  draft.value = { name: variable.name, value: variable.value, secure: !!variable.secure };
}

function closeForm() {
  adding.value = false;
  editingIndex.value = null;
  attempted.value = false;
}

function commitAdd() {
  attempted.value = true;
  if (!isDraftValid.value) return;
  emit("update:check", {
    ...props.check,
    variables: [
      ...variables.value,
      {
        id: getUUID(),
        name: draft.value.name.trim(),
        value: draft.value.value,
        secure: draft.value.secure,
        example: "",
      },
    ],
  });
  closeForm();
}

function commitEdit() {
  attempted.value = true;
  if (editingIndex.value === null || !isDraftValid.value) return;
  const next = variables.value.map((v, i) =>
    i === editingIndex.value
      ? {
          ...v,
          name: draft.value.name.trim(),
          value: draft.value.value,
          secure: draft.value.secure,
        }
      : v,
  );
  // A typed value replaces the kept one; an empty one keeps it.
  const base =
    editingKeptKey.value && draft.value.value
      ? setReplaced(props.check, editingKeptKey.value, true)
      : props.check;
  emit("update:check", { ...base, variables: next });
  closeForm();
}

// ── Delete — confirmed, then a ~6s undo re-inserts in place ────────────────

const UNDO_MS = 6000;
const lastRemoved = ref<{ variable: CheckVariable; index: number } | null>(null);
let undoTimer: ReturnType<typeof setTimeout> | null = null;

/** Index awaiting confirmation, or null when the dialog is closed. */
const pendingRemoveIndex = ref<number | null>(null);
const pendingRemove = computed(() =>
  pendingRemoveIndex.value === null ? null : (variables.value[pendingRemoveIndex.value] ?? null),
);
/** How many steps break if this goes ahead — the reason to hesitate. */
const pendingRemoveUsage = computed(() =>
  pendingRemoveIndex.value === null ? 0 : (usageCounts.value[pendingRemoveIndex.value] ?? 0),
);
const pendingRemoveWarning = computed(() =>
  pendingRemoveUsage.value
    ? t(
        "synthetics.variablesPanel.removeWarning",
        { count: pendingRemoveUsage.value },
        pendingRemoveUsage.value,
      )
    : undefined,
);
const removeDialogOpen = computed({
  get: () => pendingRemoveIndex.value !== null,
  set: (open: boolean) => {
    if (!open) pendingRemoveIndex.value = null;
  },
});

function confirmRemove() {
  const index = pendingRemoveIndex.value;
  pendingRemoveIndex.value = null;
  if (index !== null) removeVariable(index);
}

function removeVariable(index: number) {
  const removed = variables.value[index];
  if (!removed) return;
  if (editingIndex.value === index) closeForm();
  emit("update:check", {
    ...props.check,
    variables: variables.value.filter((_, i) => i !== index),
  });
  lastRemoved.value = { variable: removed, index };
  if (undoTimer) clearTimeout(undoTimer);
  undoTimer = setTimeout(() => (lastRemoved.value = null), UNDO_MS);
}

function undoRemove() {
  if (!lastRemoved.value) return;
  const { variable, index } = lastRemoved.value;
  const next = [...variables.value];
  next.splice(Math.min(index, next.length), 0, variable);
  emit("update:check", { ...props.check, variables: next });
  lastRemoved.value = null;
  if (undoTimer) clearTimeout(undoTimer);
}

/** The sources whose value takes over if this override is removed. */
const pendingRemoveFallbackScope = computed(() => {
  const row = unionRows.value.find((r) => r.name === pendingRemove.value?.name);
  if (!row) return "";
  const sources = [...row.envs];
  if (row.global) sources.push(t("synthetics.variables.global"));
  return sources.join(", ");
});

onBeforeUnmount(() => {
  if (undoTimer) clearTimeout(undoTimer);
});

const promoting = ref<CheckVariable | null>(null);
const promoteDialogOpen = computed({
  get: () => promoting.value !== null,
  set: (open: boolean) => {
    if (!open) promoting.value = null;
  },
});

/** Unchanged since the last save, so the server's copy is the one the editor shows. */
function isSaved(variable: CheckVariable): boolean {
  return (props.saved?.variables ?? []).some(
    (s) =>
      s.name === variable.name && s.value === variable.value && !!s.secure === !!variable.secure,
  );
}

const savedEnvironmentNames = computed(() =>
  (props.saved?.environments ?? [])
    .map((id) => sharedEnvironments.value.find((env) => env.id === id)?.name)
    .filter((name): name is string => Boolean(name)),
);

function onPromoted(name: string) {
  const index = variables.value.findIndex((v) => v.name === name);
  const row = variables.value[index];
  const unchanged = !!row && isSaved(row);
  emit("promoted", name);
  // An edit made while the dialog was open is new local state, not what the server moved.
  if (unchanged) {
    if (editingIndex.value === index) closeForm();
    emit("update:check", {
      ...props.check,
      variables: variables.value.filter((_, i) => i !== index),
    });
  }
  void fetchShared();
}
</script>

<template>
  <aside
    class="border-border-default bg-surface-base flex h-full min-h-0 flex-col border-s px-0.5 pt-4 pb-1"
    data-test="synthetics-check-variables-panel"
  >
    <!-- Header — pinned; h-8.5 matches the Journey toolbar row so the two
         headers sit on the same baseline across the splitter -->
    <div class="border-border-default shrink-0 border-b px-3">
      <div class="mb-3 flex h-8.5 items-center gap-2">
        <OIcon name="data-object" size="sm" class="text-text-secondary" aria-hidden="true" />
        <h3 class="text-text-heading m-0 text-base font-semibold">
          {{ t("synthetics.variablesPanel.title") }}
        </h3>
        <OBadge variant="default" size="sm" data-test="synthetics-check-variables-panel-count">{{
          headerCountText
        }}</OBadge>
        <OTooltip :content="t('synthetics.variablesPanel.resolutionOrder')" side="bottom">
          <OIcon
            name="info"
            size="sm"
            class="text-text-secondary ms-1 cursor-help"
            data-test="synthetics-check-variables-panel-hint-icon"
          />
        </OTooltip>
        <OButton
          variant="ghost"
          size="icon-xs-sq"
          icon-left="close"
          class="ms-auto"
          :aria-label="t('synthetics.variablesPanel.closePanel')"
          data-test="synthetics-check-variables-panel-close-btn"
          @click="emit('close')"
        >
          <OTooltip :content="t('synthetics.variablesPanel.closePanel')" side="bottom" />
        </OButton>
      </div>
    </div>

    <!-- Scroll region -->
    <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3">
      <!-- Undo row -->
      <div
        v-if="lastRemoved"
        class="rounded-default bg-surface-subtle flex items-center gap-2 px-3 py-1.5"
        role="status"
        data-test="synthetics-check-variables-panel-undo-row"
      >
        <OTruncatedText class="text-text-secondary flex-1 text-xs">{{
          t("synthetics.variablesPanel.removed", { name: lastRemoved.variable.name })
        }}</OTruncatedText>
        <OButton
          variant="ghost-primary"
          size="xs"
          data-test="synthetics-check-variables-panel-undo-btn"
          @click="undoRemove"
        >
          {{ t("synthetics.variablesPanel.undo") }}
        </OButton>
      </div>

      <OEmptyState
        v-if="variables.length === 0 && !adding && !unionRows.length"
        size="block"
        illustration="function"
        :title="t('synthetics.variablesPanel.emptyTitle')"
        :description="t('synthetics.variablesPanel.emptyBody')"
        :action-label="t('synthetics.authNetwork.addVariable')"
        action-icon="add"
        data-test="synthetics-check-variables-panel-empty"
        @action="openAdd()"
      />

      <section v-else class="flex flex-col gap-2">
        <div class="flex items-center gap-2">
          <h4 class="text-text-heading m-0 text-sm font-semibold">
            {{ t("synthetics.variablesPanel.local") }}
          </h4>
          <OBadge variant="default" size="sm">{{ variables.length }}</OBadge>
          <OButton
            icon-only
            icon-left="add"
            variant="outline"
            size="icon"
            class="ms-auto"
            :aria-label="t('synthetics.authNetwork.addVariable')"
            data-test="synthetics-check-variables-panel-add-variable-btn"
            @click="openAdd()"
          >
            <OTooltip :content="t('synthetics.authNetwork.addVariable')" side="top" />
          </OButton>
        </div>

        <ul v-if="variables.length" class="m-0 flex list-none flex-col gap-2 p-0">
          <li
            v-for="(variable, index) in variables"
            :key="variable.id ?? index"
            :data-test="`synthetics-check-variables-panel-card-${index}`"
          >
            <div
              v-if="editingIndex === index"
              class="rounded-default border-accent flex flex-col gap-3 border px-3 py-2.5"
              :data-test="`synthetics-check-variables-panel-edit-form-${index}`"
            >
              <OInput
                v-model="draft.name"
                :placeholder="t('synthetics.variablesPanel.namePlaceholder')"
                :error="!!draftNameError"
                :error-message="draftNameError"
                :data-test="`synthetics-check-variables-panel-edit-name-${index}-input`"
              />
              <OInput
                v-model="draft.value"
                :type="draft.secure ? 'password' : 'text'"
                autocomplete="new-password"
                :placeholder="
                  editingKeptKey
                    ? t('secrets.checkFields.keptPlaceholder')
                    : t('synthetics.authNetwork.variableValuePlaceholder')
                "
                :error="!!draftValueError"
                :error-message="draftValueError"
                :data-test="`synthetics-check-variables-panel-edit-value-${index}-input`"
              />
              <div class="flex items-center gap-2">
                <OButton
                  size="sm"
                  variant="outline"
                  class="gap-1.5"
                  :data-test="`synthetics-check-variables-panel-edit-secure-${index}-switch`"
                  @click="draft.secure = !draft.secure"
                >
                  <OSwitch :model-value="draft.secure" size="md" />
                  <OIcon name="lock" size="sm" />
                  <OTooltip
                    :content="
                      draft.secure
                        ? t('synthetics.authNetwork.variableSecureTooltipShow')
                        : t('synthetics.authNetwork.variableSecureTooltipHide')
                    "
                    side="top"
                  />
                </OButton>
                <span class="flex-1" aria-hidden="true" />
                <OButton
                  variant="outline"
                  size="sm-action"
                  :data-test="`synthetics-check-variables-panel-edit-cancel-${index}-btn`"
                  @click="closeForm"
                >
                  {{ t("common.cancel") }}
                </OButton>
                <OButton
                  variant="primary"
                  size="sm-action"
                  :data-test="`synthetics-check-variables-panel-edit-save-${index}-btn`"
                  @click="commitEdit"
                >
                  {{ t("common.save") }}
                </OButton>
              </div>
            </div>

            <div v-else class="flex min-w-0 items-center gap-2 text-sm">
              <OIcon
                name="edit-note"
                size="sm"
                class="text-text-secondary shrink-0"
                aria-hidden="true"
              />
              <span class="text-text-secondary min-w-0 truncate font-mono">
                {{ variable.name }}
                <OTooltip :content="localValueTooltip(variable)" side="top" />
              </span>
              <span v-if="unionNames.has(variable.name)" class="flex shrink-0">
                <OTooltip :content="t('synthetics.variablesPanel.overridesInherited')" side="top">
                  <OIcon
                    name="warning"
                    size="xs"
                    class="text-warning cursor-help"
                    role="img"
                    :aria-label="t('synthetics.variablesPanel.overridesInherited')"
                    :data-test="`synthetics-check-variables-panel-overrides-${index}-badge`"
                  />
                </OTooltip>
              </span>
              <div class="ms-auto flex shrink-0 items-center gap-1">
                <OButton
                  icon-only
                  icon-left="edit"
                  variant="ghost"
                  size="icon"
                  :aria-label="t('synthetics.variablesPanel.editVariable', { name: variable.name })"
                  :data-test="`synthetics-check-variables-panel-edit-${index}-btn`"
                  @click="openEdit(index)"
                >
                  <OTooltip :content="t('common.edit')" side="top" />
                </OButton>
                <OButton
                  v-if="checkId && isSaved(variable)"
                  icon-only
                  icon-left="drive-file-move"
                  variant="ghost"
                  size="icon"
                  :aria-label="t('synthetics.promoteCheck.action', { name: variable.name })"
                  :data-test="`synthetics-check-variables-panel-promote-${index}-btn`"
                  @click="promoting = variable"
                >
                  <OTooltip :content="t('synthetics.promoteCheck.tooltip')" side="top" />
                </OButton>
                <OButton
                  icon-only
                  icon-left="delete"
                  variant="ghost"
                  size="icon"
                  :aria-label="
                    t('synthetics.variablesPanel.removeVariable', { name: variable.name })
                  "
                  :data-test="`synthetics-check-variables-panel-remove-${index}-btn`"
                  @click="pendingRemoveIndex = index"
                >
                  <OTooltip :content="t('common.remove')" side="top" />
                </OButton>
              </div>
            </div>
          </li>
        </ul>

        <div
          v-if="adding"
          ref="addFormRef"
          class="rounded-default border-border-default bg-surface-subtle flex flex-col gap-3 border px-3 py-2.5"
          data-test="synthetics-check-variables-panel-add-form"
        >
          <h4 class="text-text-heading m-0 text-sm font-semibold">
            {{ t("synthetics.variablesPanel.newVariable") }}
          </h4>
          <OInput
            v-model="draft.name"
            :placeholder="t('synthetics.variablesPanel.namePlaceholder')"
            :error="!!draftNameError"
            :error-message="draftNameError"
            data-test="synthetics-check-variables-panel-add-name-input"
          />
          <OInput
            v-model="draft.value"
            :type="draft.secure ? 'password' : 'text'"
            :placeholder="t('synthetics.authNetwork.variableValuePlaceholder')"
            data-test="synthetics-check-variables-panel-add-value-input"
          />
          <div class="flex items-center gap-2">
            <OButton
              size="sm"
              variant="outline"
              class="gap-1.5"
              data-test="synthetics-check-variables-panel-add-secure-switch"
              @click="draft.secure = !draft.secure"
            >
              <OSwitch :model-value="draft.secure" size="md" />
              <OIcon name="lock" size="sm" />
              <OTooltip
                :content="
                  draft.secure
                    ? t('synthetics.authNetwork.variableSecureTooltipShow')
                    : t('synthetics.authNetwork.variableSecureTooltipHide')
                "
                side="top"
              />
            </OButton>
            <span class="flex-1" aria-hidden="true" />
            <OButton
              variant="outline"
              size="sm-action"
              data-test="synthetics-check-variables-panel-add-cancel-btn"
              @click="closeForm"
            >
              {{ t("common.cancel") }}
            </OButton>
            <OButton
              variant="primary"
              size="sm-action"
              data-test="synthetics-check-variables-panel-add-btn"
              @click="commitAdd"
            >
              {{ t("common.add") }}
            </OButton>
          </div>
        </div>
      </section>

      <SyntheticsInheritedVariables
        :rows="unionRows"
        :environments="environmentNames"
        :gaps="gaps"
      />
    </div>

    <!-- Remove confirmation — names the steps that break, which is the whole
         reason to hesitate. Undo still backs it up afterwards. -->
    <ODialog
      v-model:open="removeDialogOpen"
      size="sm"
      :title="t('synthetics.variablesPanel.removeTitle')"
      :primary-button-label="t('common.ok')"
      primary-button-variant="destructive"
      :secondary-button-label="t('common.cancel')"
      data-test="synthetics-check-variables-panel-remove-dialog"
      @click:primary="confirmRemove"
      @click:secondary="pendingRemoveIndex = null"
    >
      <p class="py-2">
        <i18n-t keypath="synthetics.variablesPanel.removeBody">
          <template #name>
            <span
              data-test="synthetics-check-variables-panel-remove-name"
              class="text-text-heading font-semibold break-all"
              >{{ pendingRemove?.name }}</span
            >
          </template>
        </i18n-t>
        {{ pendingRemoveWarning }}
      </p>
      <p v-if="pendingRemoveFallbackScope" class="pb-2">
        {{
          t("synthetics.variablesPanel.removeOverrideNote", {
            name: pendingRemove?.name ?? "",
            scope: pendingRemoveFallbackScope,
          })
        }}
      </p>
    </ODialog>

    <PromoteCheckVariableDialog
      v-if="checkId"
      v-model:open="promoteDialogOpen"
      :check-id="checkId"
      :name="promoting?.name ?? ''"
      :secure="!!promoting?.secure"
      :environments="savedEnvironmentNames"
      @done="onPromoted"
    />
  </aside>
</template>
