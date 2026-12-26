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
import OFormRadioGroup from "@/lib/forms/Radio/OFormRadioGroup.vue";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import SecurityKeyValues, { type KeyValueRow } from "./SecurityKeyValues.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { caseSettingsQuery, saveCaseSettingsMutation } from "@/services/securityCases.queries";
import type { SlaTargets } from "@/services/securityCases";
import {
  DEFAULT_AUTO_CLOSE_LOW_PRIORITY_DAYS,
  DEFAULT_QUIET_AFTER_HOURS,
  MAX_AUTO_CLOSE_LOW_PRIORITY_DAYS,
  MAX_QUIET_AFTER_HOURS,
} from "@/utils/security/caseGrouping";
import {
  AUTOMATIC,
  DEFAULT_PROMOTE_AFTER_EVALUATIONS,
  DEFAULT_PROMOTE_AFTER_HOURS,
  MAX_GROUP_WINDOW_HOURS,
  MAX_OVERFLOW_CASES_PER_HOUR,
  MAX_PROMOTE_AFTER_EVALUATIONS,
  MAX_PROMOTE_AFTER_HOURS,
  DEFAULT_SLA_TARGETS,
  MAX_SLA_DUE_SOON_MINUTES,
  MAX_SLA_MINUTES,
  SLA_PRIORITIES,
  makeCaseSettingsSchema,
  slaFields,
  slaTargetsFrom,
  windowHours,
  windowMinutes,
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
const GROUPING = [
  { value: "entity", label: "groupingEntity", hint: "groupingEntityHint" },
  { value: AUTOMATIC, label: "groupingAutomatic", hint: "groupingAutomaticHint" },
  { value: "detection", label: "groupingDetection", hint: "groupingDetectionHint" },
] as const;
const key = (k: string) => `siem.cases.settings.${k}`;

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
        default_grouping: current.default_grouping ?? AUTOMATIC,
        group_window_hours: windowHours(current.group_window_minutes),
        ...slaFields(current.sla_targets ?? DEFAULT_SLA_TARGETS),
      }
    : null;
});
const readRows = computed<KeyValueRow[]>(() => {
  const v = defaults.value;
  if (!v) return [];
  const unit = (n: number | string, key: string) => `${n} ${t(key)}`;
  return [
    {
      key: "grouping",
      label: t(key("grouping")),
      value: t(key(GROUPING.find((o) => o.value === v.default_grouping)?.label ?? "")),
    },
    {
      key: "window",
      label: t(key("groupWindowHours")),
      value: windowText(settings.data.value?.group_window_minutes ?? 0),
    },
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
    ...SLA_PRIORITIES.map((p) => ({
      key: `sla_${p}`,
      label: t("siem.queue.settings.targetOf", { priority: raw(p.toUpperCase()) }),
      value: targetText(Number(v[`sla_${p}_ack`]), storedTargets.value[p].resolve_minutes),
    })),
  ];
});
const storedTargets = computed(() => settings.data.value?.sla_targets ?? DEFAULT_SLA_TARGETS);
// The stored minutes, not the form's whole hours, so a 15-minute resolve target never reads as 0 h.
function targetText(ack: number, resolveMinutes: number) {
  return resolveMinutes % 60
    ? t("siem.queue.settings.targetValueMinutes", { ack, resolve: resolveMinutes })
    : t("siem.queue.settings.targetValue", { ack, resolve: resolveMinutes / 60 });
}
// The stored minutes, not the form's whole hours, so a 15-minute window never reads as Off.
function windowText(minutes: number) {
  if (!minutes) return t(key("readOnlyOff"));
  if (minutes % 60) {
    return t("siem.detections.caseGrouping.spanShort.minutes", { n: minutes }, minutes);
  }
  return t(key("hourCount"), { n: minutes / 60 }, minutes / 60);
}
function promoteText(evaluations: number, hours: number) {
  if (!evaluations) return t("siem.cases.settings.readOnlyOff");
  return t("siem.cases.settings.promoteValue", {
    evaluations: t("siem.cases.settings.evaluationCount", { n: evaluations }, evaluations),
    hours: t("siem.cases.settings.hourCount", { n: hours }, hours),
  });
}
const save = useMutation(() => saveCaseSettingsMutation(org.value));
const saveError = ref<I18nText | null>(null);
// The field shows whole hours, so equality with the shown value cannot tell an edit from none.
const windowEdited = ref(false);
const windowListeners = {
  onChange: () => {
    windowEdited.value = true;
  },
};
const resolveTouched = new Set<string>();
const resolveListeners = Object.fromEntries(
  SLA_PRIORITIES.map((p) => [
    p,
    {
      onChange: () => {
        resolveTouched.add(`sla_${p}_resolve`);
      },
    },
  ]),
);

watch(
  () => props.open,
  (open) => {
    if (open) saveError.value = null;
  },
);
// The values the mounted form started from; the cache may refresh under it while it is open.
const shown = ref<CaseSettingsValues | null>(null);
// Every mount of the form starts from the stored window, so the edit bit lives as long as it.
function onFormMounted() {
  windowEdited.value = false;
  resolveTouched.clear();
  shown.value = defaults.value;
}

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

// An older server sends no targets; they are sent back only once one is edited.
function slaTargetsToSave(
  value: CaseSettingsValues,
  before: CaseSettingsValues | null,
  stored: SlaTargets | undefined,
): { sla_targets?: SlaTargets } {
  if (!before) return stored ? { sla_targets: stored } : {};
  const targets = slaTargetsFrom(value, before, stored ?? DEFAULT_SLA_TARGETS, resolveTouched);
  const edited = JSON.stringify(targets) !== JSON.stringify(stored ?? DEFAULT_SLA_TARGETS);
  return stored || edited ? { sla_targets: targets } : {};
}

async function onSubmit(value: CaseSettingsValues) {
  const parsed = schema.parse(value);
  const current = settings.data.value;
  if (!current) return;
  saveError.value = null;
  const { default_grouping, group_window_hours, ...rest } = parsed;
  const fields = Object.fromEntries(Object.entries(rest).filter(([k]) => !k.startsWith("sla_")));
  const before = shown.value ?? defaults.value;
  // Only what was changed in the form overrides the server's latest values, which may be newer.
  const changed = Object.fromEntries(
    Object.entries(fields).filter(
      ([k, v]) => Number(v) !== Number(before?.[k as keyof CaseSettingsValues]),
    ),
  );
  const grouping =
    default_grouping === before?.default_grouping
      ? (current.default_grouping ?? null)
      : default_grouping === AUTOMATIC
        ? null
        : default_grouping;
  try {
    await save.mutateAsync({
      ...current,
      ...changed,
      default_grouping: grouping,
      group_window_minutes: windowMinutes(
        group_window_hours,
        current.group_window_minutes,
        windowEdited.value,
      ),
      ...slaTargetsToSave(parsed, before, current.sla_targets),
    });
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
        @vue:mounted="onFormMounted"
        @submit="onSubmit"
      >
        <span class="text-text-label -mb-3 text-sm font-medium">{{ t(key("grouping")) }}</span>
        <OFormRadioGroup
          name="default_grouping"
          :label="t(key('grouping'))"
          orientation="vertical"
          class="flex flex-col gap-2"
          data-test="security-case-settings-grouping"
        >
          <ORadio
            v-for="o in GROUPING"
            :key="o.value"
            :value="o.value"
            variant="card"
            :data-test="`security-case-settings-grouping-${o.value}`"
          >
            <template #label>
              <span class="flex flex-col gap-1">
                <span>{{ t(key(o.label)) }}</span>
                <span class="text-text-secondary text-xs font-normal">{{ t(key(o.hint)) }}</span>
              </span>
            </template>
          </ORadio>
        </OFormRadioGroup>
        <span class="text-input-hint -mt-3 text-xs leading-snug">{{ t(key("groupingHint")) }}</span>
        <OFormInput
          name="group_window_hours"
          type="number"
          :min="0"
          :max="MAX_GROUP_WINDOW_HOURS"
          :label="t(key('groupWindowHours'))"
          :suffix="t(key('hours'))"
          :help-text="t(key('groupWindowHint'))"
          :listeners="windowListeners"
          required
          data-test="security-case-settings-window"
        />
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
        <div class="flex flex-col gap-3" data-test="security-case-settings-sla">
          <span class="text-text-label text-sm font-medium">{{
            t("siem.queue.settings.sla")
          }}</span>
          <span class="text-input-hint -mt-2 text-xs leading-snug">{{
            t("siem.queue.settings.slaHint")
          }}</span>
          <div v-for="p in SLA_PRIORITIES" :key="p" class="grid grid-cols-2 gap-3">
            <OFormInput
              :name="`sla_${p}_ack`"
              type="number"
              :min="0"
              :max="MAX_SLA_MINUTES"
              :label="t('siem.queue.settings.ackOf', { priority: raw(p.toUpperCase()) })"
              :suffix="t('siem.queue.settings.minutes')"
              required
              :data-test="`security-case-settings-sla-${p}-ack`"
            />
            <OFormInput
              :name="`sla_${p}_resolve`"
              type="number"
              :min="0"
              :max="MAX_SLA_MINUTES / 60"
              :label="t('siem.queue.settings.resolveOf', { priority: raw(p.toUpperCase()) })"
              :suffix="t('siem.cases.settings.hours')"
              required
              :listeners="resolveListeners[p]"
              :data-test="`security-case-settings-sla-${p}-resolve`"
            />
          </div>
          <OFormInput
            name="sla_due_soon"
            type="number"
            :min="1"
            :max="MAX_SLA_DUE_SOON_MINUTES"
            :label="t('siem.queue.settings.dueSoon')"
            :suffix="t('siem.queue.settings.minutes')"
            :help-text="t('siem.queue.settings.dueSoonHint')"
            required
            data-test="security-case-settings-sla-due-soon"
          />
        </div>
      </OForm>
    </div>
  </ODialog>
</template>
