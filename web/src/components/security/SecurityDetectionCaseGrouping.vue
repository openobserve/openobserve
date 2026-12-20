<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- A detection's case grouping: how its alerts become cases, how long a case takes repeats, and what reopens. -->
<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormRadioGroup from "@/lib/forms/Radio/OFormRadioGroup.vue";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import SecurityKeyValues, { type KeyValueRow } from "./SecurityKeyValues.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import securitySigma from "@/services/securitySigma";
import { invalidateSiemDetections } from "@/composables/security/useSiemDetections";
import { caseOptionsOf } from "@/utils/security/caseGrouping";
import type { DetectionEditTarget } from "./SecurityNewDetectionDialog.vue";
import {
  DEFAULT_CHOICE,
  caseGroupingValues,
  caseOptionsFrom,
  makeCaseGroupingSchema,
  type CaseGroupingValues,
} from "./SecurityDetectionCaseGrouping.schema";

const props = defineProps<{
  orgId: string;
  /** The detection's stored rule and schedule, which a save sends back unchanged; null when it has none. */
  target: DetectionEditTarget | null;
  attributes: Record<string, unknown> | null | undefined;
  canAuthor: boolean;
}>();
const emit = defineEmits<{ saved: [] }>();

const { t } = useI18nTyped();
const schema = makeCaseGroupingSchema(t);
const stored = computed(() => caseGroupingValues(caseOptionsOf(props.attributes)));
const editable = computed(() => props.canAuthor && !!props.target);
const saving = ref(false);
const saveError = ref<I18nText | null>(null);

const form = useOForm<CaseGroupingValues>({
  defaultValues: stored.value,
  schema,
  onSubmit: async (value) => onSubmit(value),
});
watch(stored, (values) => form.reset(values));

const GROUPING = [
  { value: DEFAULT_CHOICE, label: "default", hint: "defaultHint" },
  { value: "entity", label: "entity", hint: "entityHint" },
  { value: "detection", label: "detection", hint: "detectionHint" },
] as const;
const REOPEN = [
  { value: "new", label: "reopenNew", hint: "reopenNewHint" },
  { value: "reopen", label: "reopenExisting", hint: "reopenExistingHint" },
] as const;
// Minutes are offered only for a stored span that isn't whole hours, so it can be kept exactly.
const unitOptions = computed(() => [
  ...(stored.value.spanUnit === "minutes"
    ? [{ label: t("siem.detections.caseGrouping.minutes"), value: "minutes" }]
    : []),
  { label: t("siem.detections.caseGrouping.hours"), value: "hours" },
  { label: t("siem.detections.caseGrouping.days"), value: "days" },
]);
const notifyOptions = computed(() => [
  { label: t("siem.detections.caseGrouping.notifyDefault"), value: DEFAULT_CHOICE },
  { label: t("siem.detections.caseGrouping.notifyHourly"), value: "hourly" },
  { label: t("siem.detections.caseGrouping.notifyOff"), value: "off" },
]);

const key = (k: string) => `siem.detections.caseGrouping.${k}`;
const readRows = computed<KeyValueRow[]>(() => {
  const v = stored.value;
  const label = <T extends { value: string; label: string }>(list: readonly T[], value: string) =>
    t(key(list.find((o) => o.value === value)?.label ?? ""));
  return [
    { key: "grouping", label: t(key("grouping")), value: label(GROUPING, v.grouping) },
    {
      key: "span",
      label: t(key("span")),
      value: `${v.spanValue} ${t(key(v.spanUnit))}`,
    },
    { key: "reopen", label: t(key("reopen")), value: label(REOPEN, v.reopen) },
    {
      key: "notify",
      label: t(key("notify")),
      value: notifyOptions.value.find((o) => o.value === v.notify)?.label ?? "",
    },
  ];
});

async function onSubmit(value: CaseGroupingValues) {
  const target = props.target;
  if (!target || !editable.value) return;
  schema.parse(value);
  saving.value = true;
  saveError.value = null;
  try {
    await securitySigma.updateDetection(props.orgId, target.alertId, {
      rule_yaml: target.yaml,
      stream: target.stream,
      source_type: target.sourceType || undefined,
      period: target.period,
      frequency: target.frequency,
      silence: target.silence,
      destinations: target.destinations,
      case_options: caseOptionsFrom(value),
    });
    invalidateSiemDetections(props.orgId);
    toast({
      variant: "success",
      message: t(key("saved"), { name: target.name }),
    });
    emit("saved");
  } catch (e: any) {
    saveError.value = e?.response?.data?.message || t(key("saveFailed"));
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="flex flex-col gap-4" data-test="security-detection-case-grouping">
    <OBanner
      v-if="canAuthor && !target"
      variant="info"
      icon="info-outline"
      dense
      data-test="security-detection-case-grouping-no-rule"
      >{{ t(key("noRule")) }}</OBanner
    >
    <template v-if="!editable">
      <SecurityKeyValues :rows="readRows" data-test="security-detection-case-grouping-read-only" />
      <span v-if="!canAuthor" class="text-text-secondary text-xs">{{ t(key("readOnly")) }}</span>
    </template>
    <OForm v-else :form="form" class="flex flex-col gap-5">
      <OBanner
        v-if="saveError"
        variant="error-soft"
        icon="error-outline"
        dense
        data-test="security-detection-case-grouping-error"
        >{{ saveError }}</OBanner
      >
      <span class="text-text-label -mb-3 text-sm font-medium">{{ t(key("grouping")) }}</span>
      <OFormRadioGroup
        name="grouping"
        :label="t(key('grouping'))"
        orientation="vertical"
        class="flex flex-col gap-2"
        data-test="security-detection-case-grouping-mode"
      >
        <ORadio
          v-for="o in GROUPING"
          :key="o.value"
          :value="o.value"
          variant="card"
          :data-test="`security-detection-case-grouping-${o.value}`"
        >
          <template #label>
            <span class="flex flex-col gap-1">
              <span>{{ t(key(o.label)) }}</span>
              <span class="text-text-secondary text-xs font-normal">{{ t(key(o.hint)) }}</span>
            </span>
          </template>
        </ORadio>
      </OFormRadioGroup>
      <div class="flex flex-col gap-1">
        <div class="flex items-start gap-2">
          <div class="w-56">
            <OFormInput
              name="spanValue"
              type="number"
              :min="1"
              :label="t(key('span'))"
              required
              data-test="security-detection-case-grouping-span"
            />
          </div>
          <div class="w-32">
            <OFormSelect
              name="spanUnit"
              :label="t(key('spanUnit'))"
              :options="unitOptions"
              data-test="security-detection-case-grouping-span-unit"
            />
          </div>
        </div>
        <span class="text-text-secondary text-xs">{{ t(key("spanHint")) }}</span>
      </div>
      <span class="text-text-label -mb-3 text-sm font-medium">{{ t(key("reopen")) }}</span>
      <OFormRadioGroup
        name="reopen"
        :label="t(key('reopen'))"
        orientation="vertical"
        class="flex flex-col gap-2"
        data-test="security-detection-case-grouping-reopen"
      >
        <ORadio
          v-for="o in REOPEN"
          :key="o.value"
          :value="o.value"
          :data-test="`security-detection-case-grouping-reopen-${o.value}`"
        >
          <template #label>
            <span class="flex flex-col gap-0.5">
              <span>{{ t(key(o.label)) }}</span>
              <span class="text-text-secondary text-xs font-normal">{{ t(key(o.hint)) }}</span>
            </span>
          </template>
        </ORadio>
      </OFormRadioGroup>
      <OFormSelect
        name="notify"
        :label="t(key('notify'))"
        :help-text="t(key('notifyHint'))"
        :options="notifyOptions"
        class="max-w-80"
        data-test="security-detection-case-grouping-notify"
      />
      <div class="border-border-default flex items-center gap-3 border-t pt-3">
        <span class="text-text-secondary flex-1 text-xs">{{ t(key("footer")) }}</span>
        <OButton
          type="submit"
          variant="primary"
          size="sm-action"
          :loading="saving"
          data-test="security-detection-case-grouping-save"
          >{{ t(key("save")) }}</OButton
        >
      </div>
    </OForm>
  </div>
</template>
