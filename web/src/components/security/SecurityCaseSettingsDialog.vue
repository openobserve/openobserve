<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useStore } from "vuex";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import SecurityKeyValues, { type KeyValueRow } from "./SecurityKeyValues.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { caseSettingsQuery, saveCaseSettingsMutation } from "@/services/securityCases.queries";
import {
  DEFAULT_AUTO_CLOSE_LOW_PRIORITY_DAYS,
  DEFAULT_QUIET_AFTER_HOURS,
  MAX_AUTO_CLOSE_LOW_PRIORITY_DAYS,
  MAX_QUIET_AFTER_HOURS,
} from "@/utils/security/caseGrouping";
import {
  DEFAULT_PROMOTE_AFTER_EVALUATIONS,
  DEFAULT_PROMOTE_AFTER_HOURS,
  MAX_OVERFLOW_CASES_PER_HOUR,
  MAX_PROMOTE_AFTER_EVALUATIONS,
  MAX_PROMOTE_AFTER_HOURS,
  makeCaseSettingsSchema,
  type CaseSettingsValues,
} from "./SecurityCaseSettingsDialog.schema";

const props = defineProps<{
  open: boolean;
  /** Shows the values as text, for someone who may read but not change them. */
  readOnly?: boolean;
}>();
const emit = defineEmits<{ "update:open": [open: boolean] }>();

const { t } = useI18nTyped();
const store = useStore();
const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
const FORM_ID = "security-case-settings-form";
const schema = makeCaseSettingsSchema(t);

const settings = useQuery(() => ({
  ...caseSettingsQuery(org.value),
  enabled: props.open && !!org.value,
}));
const defaults = computed<CaseSettingsValues | null>(() => {
  const current = settings.data.value;
  return current
    ? {
        quiet_after_hours: current.quiet_after_hours ?? DEFAULT_QUIET_AFTER_HOURS,
        auto_close_low_priority_days:
          current.auto_close_low_priority_days ?? DEFAULT_AUTO_CLOSE_LOW_PRIORITY_DAYS,
        overflow_cases_per_hour: current.overflow_cases_per_hour ?? 0,
        promote_after_evaluations:
          current.promote_after_evaluations ?? DEFAULT_PROMOTE_AFTER_EVALUATIONS,
        promote_after_hours: current.promote_after_hours ?? DEFAULT_PROMOTE_AFTER_HOURS,
      }
    : null;
});
const readRows = computed<KeyValueRow[]>(() => {
  const v = defaults.value;
  if (!v) return [];
  const unit = (n: number | string, key: string) => `${n} ${t(key)}`;
  return [
    {
      key: "quiet",
      label: t("siem.cases.settings.quietAfterHours"),
      value: unit(v.quiet_after_hours, "siem.cases.settings.hours"),
    },
    {
      key: "close",
      label: t("siem.cases.settings.autoCloseLowPriorityDays"),
      value: unit(v.auto_close_low_priority_days, "siem.cases.settings.days"),
    },
    {
      key: "overflow",
      label: t("siem.cases.settings.overflowCasesPerHour"),
      value: Number(v.overflow_cases_per_hour)
        ? unit(v.overflow_cases_per_hour, "siem.cases.settings.casesPerHour")
        : t("siem.cases.settings.readOnlyOff"),
    },
    {
      key: "promote",
      label: t("siem.cases.settings.promoteShort"),
      value: promoteText(Number(v.promote_after_evaluations), Number(v.promote_after_hours)),
    },
  ];
});
function promoteText(evaluations: number, hours: number) {
  if (!evaluations) return t("siem.cases.settings.readOnlyOff");
  return t("siem.cases.settings.promoteValue", {
    evaluations: t("siem.cases.settings.evaluationCount", { n: evaluations }, evaluations),
    hours: t("siem.cases.settings.hourCount", { n: hours }, hours),
  });
}
const save = useMutation(() => saveCaseSettingsMutation(org.value));
const saveError = ref<I18nText | null>(null);

watch(
  () => props.open,
  (open) => {
    if (open) saveError.value = null;
  },
);

const serverMessage = (err: unknown): I18nText | null => {
  const data = (err as { response?: { data?: { message?: string; error?: string } } })?.response
    ?.data;
  return raw(data?.message ?? data?.error) || null;
};

const loadError = computed<I18nText | null>(() =>
  settings.isError.value
    ? serverMessage(settings.error.value) || t("siem.cases.settings.loadFailed")
    : null,
);

async function onSubmit(value: CaseSettingsValues) {
  const parsed = schema.parse(value);
  const current = settings.data.value;
  if (!current) return;
  saveError.value = null;
  try {
    await save.mutateAsync({ ...current, ...parsed });
  } catch (err) {
    saveError.value = serverMessage(err) || t("siem.cases.settings.saveFailed");
    return;
  }
  toast({ variant: "success", message: t("siem.cases.settings.saved") });
  emit("update:open", false);
}
</script>

<template>
  <ODialog
    :open="open"
    size="sm"
    :title="t('siem.cases.settings.title')"
    :form-id="FORM_ID"
    :primary-button-label="readOnly ? undefined : t('siem.cases.settings.save')"
    :primary-button-disabled="!defaults"
    :secondary-button-label="readOnly ? t('common.close') : t('siem.cases.close.cancel')"
    data-test="security-case-settings-dialog"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <div class="flex flex-col gap-4">
      <OBanner
        v-if="saveError"
        variant="error-soft"
        icon="error-outline"
        dense
        data-test="security-case-settings-save-error"
        >{{ saveError }}</OBanner
      >
      <OBanner
        v-if="loadError"
        variant="error-soft"
        icon="error-outline"
        dense
        data-test="security-case-settings-load-error"
        >{{ loadError }}</OBanner
      >
      <div
        v-else-if="!defaults"
        class="flex justify-center py-6"
        data-test="security-case-settings-loading"
      >
        <OSpinner />
      </div>
      <template v-else-if="readOnly">
        <SecurityKeyValues :rows="readRows" data-test="security-case-settings-read-only" />
        <span class="text-text-secondary text-xs">{{ t("siem.cases.settings.readOnly") }}</span>
      </template>
      <OForm
        v-else-if="open"
        :id="FORM_ID"
        :schema="schema"
        :default-values="defaults"
        class="flex flex-col gap-5"
        @submit="onSubmit"
      >
        <OFormInput
          name="quiet_after_hours"
          type="number"
          :min="1"
          :max="MAX_QUIET_AFTER_HOURS"
          :label="t('siem.cases.settings.quietAfterHours')"
          :suffix="t('siem.cases.settings.hours')"
          :help-text="t('siem.cases.settings.quietAfterHoursHint')"
          required
          data-test="security-case-settings-quiet"
        />
        <OFormInput
          name="auto_close_low_priority_days"
          type="number"
          :min="0"
          :max="MAX_AUTO_CLOSE_LOW_PRIORITY_DAYS"
          :label="t('siem.cases.settings.autoCloseLowPriorityDays')"
          :suffix="t('siem.cases.settings.days')"
          :help-text="t('siem.cases.settings.autoCloseLowPriorityDaysHint')"
          required
          data-test="security-case-settings-auto-close"
        />
        <OFormInput
          name="overflow_cases_per_hour"
          type="number"
          :min="0"
          :max="MAX_OVERFLOW_CASES_PER_HOUR"
          :label="t('siem.cases.settings.overflowCasesPerHour')"
          :suffix="t('siem.cases.settings.casesPerHour')"
          :help-text="t('siem.cases.settings.overflowCasesPerHourHint')"
          required
          data-test="security-case-settings-overflow"
        />
        <div class="flex flex-col gap-1" data-test="security-case-settings-promote">
          <div class="grid grid-cols-2 gap-3">
            <OFormInput
              name="promote_after_evaluations"
              type="number"
              :min="0"
              :max="MAX_PROMOTE_AFTER_EVALUATIONS"
              :label="t('siem.cases.settings.promoteAfterEvaluations')"
              :suffix="t('siem.cases.settings.evaluations')"
              required
              data-test="security-case-settings-promote-evaluations"
            />
            <OFormInput
              name="promote_after_hours"
              type="number"
              :min="0"
              :max="MAX_PROMOTE_AFTER_HOURS"
              :label="t('siem.cases.settings.promoteAfterHours')"
              :suffix="t('siem.cases.settings.hours')"
              required
              data-test="security-case-settings-promote-hours"
            />
          </div>
          <span class="text-input-hint text-xs leading-snug">{{
            t("siem.cases.settings.promoteHint")
          }}</span>
        </div>
      </OForm>
    </div>
  </ODialog>
</template>
