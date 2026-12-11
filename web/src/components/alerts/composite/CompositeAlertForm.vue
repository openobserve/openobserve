<!-- Copyright 2026 OpenObserve Inc. -->

<script setup lang="ts">
import { computed, inject, ref, watch } from "vue";

import CompositeAlertPreview from "./CompositeAlertPreview.vue";
import CompositeChildSelector from "./CompositeChildSelector.vue";
import CompositeExpressionBuilder from "./CompositeExpressionBuilder.vue";
import AlertTierPlace from "../AlertTierPlace.vue";
import alertsService from "@/services/alerts";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OSettingRow from "@/lib/core/SettingRow/OSettingRow.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { FORM_CONTEXT_KEY } from "@/lib/forms/Form/OForm.types";
import { useTierVisibility } from "@/composables/alerts/useAlertSettingTiers";
import type {
  CompositeAlertChild,
  CompositeAlertDraft,
  CompositeAlertValidationRequest,
  CompositeAlertValidationResponse,
  StaleChildPolicy,
} from "@/ts/interfaces/alert";
import { raw, useI18nTyped } from "@/types/i18n";
import type { AlertSectionTargets } from "@/components/alerts/alertFormSections";
import {
  type CompositeChildOption,
  rawToLettered,
  removeExpressionOperand,
  validateExpression,
} from "./expression";
import {
  stalePolicyHelpText,
  stalePolicyLabel,
  stalePolicyOptions as staleOptionsFor,
} from "./stalePolicy";

const props = withDefaults(
  defineProps<{
    modelValue: CompositeAlertDraft | Record<string, unknown>;
    orgIdentifier?: string;
    folderId?: string;
    availableChildren?: CompositeChildOption[];
    /** Opt-in: the sectioned alert editor renders the expression and the preview in its own sections. */
    sectionTargets?: AlertSectionTargets | null;
  }>(),
  {
    sectionTargets: null,
    folderId: "default",
    orgIdentifier: undefined,
    availableChildren: () => [],
  },
);

const emit = defineEmits<{
  (event: "update:modelValue", value: CompositeAlertDraft): void;
  (event: "validation", value: CompositeAlertValidationResponse | { valid: false }): void;
}>();

const { t } = useI18nTyped();
const preview = ref<CompositeAlertValidationResponse | null>(null);
let validationSequence = 0;

const draft = computed(() => props.modelValue as unknown as CompositeAlertDraft);
const tierShows = useTierVisibility();
// Without an enclosing form, problems show at once.
const enclosingForm = inject(FORM_CONTEXT_KEY, null);
const submitAttempted = enclosingForm
  ? enclosingForm.useStore((s: { submissionAttempts: number }) => s.submissionAttempts > 0)
  : ref(true);
const selectedChildren = computed<CompositeChildOption[]>(() => {
  const children = draft.value.children ?? [];
  return children.map((child) => child as CompositeChildOption);
});
const selectedIds = computed(() => selectedChildren.value.map((child) => child.alert_id));
// One picked alert is still a form in progress; its hint says what is missing, so red waits.
const expressionTouched = ref(false);
const showProblems = computed(
  () => selectedIds.value.length > 1 || expressionTouched.value || submitAttempted.value,
);
const summaryExpression = computed(() => {
  const lettered = rawToLettered(
    draft.value.composite_condition.expression,
    selectedChildren.value,
  );
  return lettered || "—";
});
const stalePolicyOptions = computed(() => staleOptionsFor(t));
const stalePolicyHelp = computed(() =>
  stalePolicyHelpText(draft.value.composite_condition.stale_child_policy, t),
);

const updateCondition = (patch: Partial<CompositeAlertDraft["composite_condition"]>): void => {
  emit("update:modelValue", {
    ...draft.value,
    composite_condition: {
      ...draft.value.composite_condition,
      ...patch,
    },
  });
};

const updateSelectedIds = (ids: string[]): void => {
  const known = [...selectedChildren.value, ...props.availableChildren];
  const children = ids
    .map((id) => known.find((child) => child.alert_id === id))
    .filter((child): child is CompositeChildOption => child !== undefined);
  // A removed child must also leave the expression, or the dangling `{id}` makes
  // the draft unparseable until the user notices and edits it by hand.
  const removed = selectedIds.value.filter((id) => !ids.includes(id));
  let expression = draft.value.composite_condition.expression;
  for (const id of removed) {
    expression = removeExpressionOperand(expression, id);
  }
  // Removing an operand from the backend's canonical nested form can leave a
  // dangling operator (`( && B)`); in that case rebuild a flat AND join so the
  // draft stays valid instead of blocking Save. The flat-case removal above is
  // left untouched so OR/NOT structures survive.
  if (removed.length && !validateExpression(expression, children).valid) {
    expression = ids.map((id) => `{${id}}`).join(" && ");
  }
  emit("update:modelValue", {
    ...draft.value,
    composite_condition: {
      ...draft.value.composite_condition,
      expression,
    },
    children: children as CompositeAlertChild[],
  });
};

const validateDraft = async (): Promise<void> => {
  const sequence = ++validationSequence;
  const local = validateExpression(
    draft.value.composite_condition.expression,
    selectedChildren.value,
  );
  if (!local.valid) {
    // Invalidate in-flight server replies so a slower one for an older valid expression can't re-enable Save.
    validationSequence++;
    preview.value = null;
    emit("validation", { valid: false });
    return;
  }

  const request: CompositeAlertValidationRequest = {
    composite_condition: draft.value.composite_condition,
    ...(draft.value.id ? { composite_id: draft.value.id } : {}),
    folder_id: props.folderId,
  };
  try {
    const response = await alertsService.validateComposite(
      props.orgIdentifier ?? props.folderId,
      request,
    );
    if (sequence !== validationSequence) return;
    preview.value = response.data;
    emit("validation", response.data);
  } catch (e: any) {
    if (sequence !== validationSequence) return;
    preview.value = {
      valid: false,
      canonical_expression: draft.value.composite_condition.expression,
      children: [],
      warnings: [],
      errors: [{ code: e.response?.data?.message || "validation_unavailable" }],
      result: null,
      result_level: null,
    };
    emit("validation", preview.value);
  }
};

watch(
  () => [
    draft.value.id,
    draft.value.composite_condition.expression,
    draft.value.composite_condition.warning_counts_as_firing,
    draft.value.composite_condition.stale_child_policy,
    selectedIds.value.join(","),
    props.folderId,
  ],
  validateDraft,
  { immediate: true },
);
</script>

<template>
  <section
    :class="[
      'grid grid-cols-1 gap-4',
      sectionTargets ? '' : 'xl:grid-cols-[minmax(0,6.5fr)_minmax(0,3.5fr)]',
    ]"
    data-test="alerts-composite-form"
  >
    <div class="flex min-w-0 flex-col">
      <!-- Watch: the alerts to combine, in section 1. -->
      <Teleport
        :to="sectionTargets?.compositeChildren"
        :disabled="!sectionTargets?.compositeChildren"
      >
        <div class="flex min-w-0 flex-col gap-1" data-test="alerts-composite-sub-alerts-row">
          <CompositeChildSelector
            :model-value="selectedIds"
            :options="availableChildren"
            :max="10"
            @update:model-value="updateSelectedIds"
          />
          <p class="text-text-secondary m-0 text-xs">{{ t("alerts.form.composite.alertsHelp") }}</p>
        </div>
      </Teleport>

      <Teleport
        :to="sectionTargets?.compositeCondition"
        :disabled="!sectionTargets?.compositeCondition"
      >
        <OSettingRow
          :label="t('alerts.composite.fireWhen')"
          :info="t('alerts.composite.banner')"
          fill
          data-test="alerts-composite-expression-row"
        >
          <CompositeExpressionBuilder
            :model-value="draft.composite_condition.expression"
            :selected-children="selectedChildren"
            :show-errors="showProblems"
            @update:model-value="
              expressionTouched = true;
              updateCondition({ expression: $event });
            "
          />
        </OSettingRow>
      </Teleport>

      <!-- Inside section 2's Optional Settings group, like Must Last and the other optional rows. -->
      <Teleport
        :to="sectionTargets?.compositeOptional"
        :disabled="!sectionTargets?.compositeOptional"
      >
        <AlertTierPlace id="compositeWarningCounts">
          <OSettingRow
            v-if="tierShows('compositeWarningCounts')"
            :label="t('alerts.tiers.names.compositeWarningCounts')"
            :description="t('alerts.composite.warningCountsHelp')"
            fill
            data-test="alerts-composite-warning-row"
          >
            <OSwitch
              :model-value="draft.composite_condition.warning_counts_as_firing"
              off-tone="neutral"
              state-text
              :aria-label="t('alerts.composite.warningCountsAsFiring')"
              data-test="alerts-composite-warning-counts-as-firing"
              @update:model-value="updateCondition({ warning_counts_as_firing: Boolean($event) })"
            />
          </OSettingRow>
        </AlertTierPlace>

        <AlertTierPlace id="compositeStalePolicy">
          <OSettingRow
            v-if="tierShows('compositeStalePolicy')"
            :label="t('alerts.tiers.names.compositeStalePolicy')"
            fill
            data-test="alerts-composite-stale-policy-row"
          >
            <template #description>
              <span data-test="alerts-composite-stale-policy-help">{{ stalePolicyHelp }}</span>
            </template>
            <div class="w-50 max-md:w-full">
              <OSelect
                :model-value="draft.composite_condition.stale_child_policy"
                :options="stalePolicyOptions"
                :aria-label="t('alerts.composite.stalePolicy')"
                :searchable="false"
                data-test="alerts-composite-stale-policy"
                :data-value="draft.composite_condition.stale_child_policy"
                @update:model-value="
                  updateCondition({ stale_child_policy: $event as StaleChildPolicy })
                "
              />
            </div>
          </OSettingRow>
        </AlertTierPlace>
      </Teleport>
    </div>

    <!-- Right column: live preview + summary -->
    <div class="flex min-w-0 flex-col gap-4 empty:hidden">
      <Teleport
        :to="sectionTargets?.compositePreview"
        :disabled="!sectionTargets?.compositePreview"
      >
        <div class="bg-card-glass-bg rounded-default border-border-default border">
          <div class="border-border-default flex items-center border-b px-3 py-2.5">
            <span class="text-text-heading text-sm font-medium">{{ t("alerts.preview") }}</span>
          </div>
          <div class="min-h-0 overflow-auto px-3 py-2">
            <CompositeAlertPreview
              v-if="preview"
              :preview="preview"
              :expression="draft.composite_condition.expression"
              :selected-children="selectedChildren"
            />
            <div
              v-else-if="showProblems"
              class="text-text-secondary flex items-center justify-center gap-2 py-6 text-sm"
            >
              {{ t("alerts.composite.invalidExpression") }}
            </div>
            <div
              v-else
              class="text-text-secondary flex flex-col items-center justify-center gap-2 py-6 text-center text-sm"
              data-test="alerts-composite-preview-empty"
            >
              <OIcon name="query-stats" size="lg" class="opacity-20" />
              {{ t("alerts.form.composite.previewEmpty") }}
            </div>
          </div>
        </div>
      </Teleport>

      <div
        v-if="!sectionTargets"
        class="bg-card-glass-bg rounded-default border-border-default border"
      >
        <div class="border-border-default flex items-center border-b px-3 py-2.5">
          <span class="text-text-heading text-sm font-medium">{{ t("alerts.summary.title") }}</span>
        </div>
        <div class="px-3 py-2">
          <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt class="text-text-secondary whitespace-nowrap">{{ t("alerts.composite.name") }}</dt>
            <dd class="text-text-heading min-w-0 break-words">
              {{ raw(draft.name) || raw("—") }}
            </dd>
            <dt class="text-text-secondary whitespace-nowrap">{{ t("alerts.composite.type") }}</dt>
            <dd class="text-text-heading">{{ t("alerts.compositeAlert") }}</dd>
            <dt class="text-text-secondary whitespace-nowrap">
              {{ t("alerts.composite.expression") }}
            </dt>
            <dd class="text-text-heading min-w-0 font-mono text-xs break-all">
              {{ raw(summaryExpression) }}
            </dd>
            <dt class="text-text-secondary whitespace-nowrap">
              {{ t("alerts.composite.alertsLabel") }}
            </dt>
            <dd class="text-text-heading">{{ raw(String(selectedIds.length)) }}</dd>
            <dt class="text-text-secondary whitespace-nowrap">
              {{ t("alerts.composite.warningCountsAsFiring") }}
            </dt>
            <dd class="text-text-heading">
              {{
                draft.composite_condition.warning_counts_as_firing
                  ? t("alerts.composite.yes")
                  : t("alerts.composite.no")
              }}
            </dd>
            <dt class="text-text-secondary whitespace-nowrap">
              {{ t("alerts.composite.stalePolicy") }}
            </dt>
            <dd class="text-text-heading">
              {{ stalePolicyLabel(draft.composite_condition.stale_child_policy, t) }}
            </dd>
            <dt class="text-text-secondary whitespace-nowrap">
              {{ t("alerts.composite.levelWhenFiring") }}
            </dt>
            <dd class="text-text-heading">{{ t("alerts.composite.levelWhenFiringValue") }}</dd>
          </dl>
        </div>
      </div>
    </div>
  </section>
</template>
