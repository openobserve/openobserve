<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useStore } from "vuex";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { useOForm } from "@/lib/forms/Form/useOForm";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormRadioGroup from "@/lib/forms/Radio/OFormRadioGroup.vue";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import type { EscalateResult } from "@/services/securityCases";
import { escalateCaseMutation, escalationTargetsQuery } from "@/services/securityCases.queries";
import { toneOfPriority } from "@/utils/security/cases";
import { linkedName } from "@/utils/security/caseGrouping";
import { toneLabelKey } from "@/utils/security/severity";
import {
  ESCALATE_LINK,
  ESCALATE_NEW,
  ESCALATE_SEVERITIES,
  escalateBody,
  escalateErrorKey,
  makeEscalateSchema,
  type EscalateValues,
} from "./SecurityCaseEscalateDialog.schema";

const props = withDefaults(
  defineProps<{
    open: boolean;
    caseId: string;
    title: string;
    /** P1 to P4; the new incident's default severity. */
    priority: string;
    /** Incidents create, which "open a new incident" needs. */
    canOpenNew?: boolean;
    /** Incidents update, which "link an existing incident" needs. */
    canLink?: boolean;
  }>(),
  { canOpenNew: true, canLink: true },
);
const emit = defineEmits<{
  "update:open": [open: boolean];
  escalated: [result: EscalateResult];
}>();

const { t } = useI18nTyped();
const store = useStore();
const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
const FORM_ID = "security-case-escalate-form";
const schema = makeEscalateSchema(t);
// A case priority outside P1 to P4 should not page anyone at P1, so it falls back to P3.
const defaults = (): EscalateValues => ({
  mode: props.canOpenNew ? ESCALATE_NEW : ESCALATE_LINK,
  incident: "",
  title: props.title,
  severity: (ESCALATE_SEVERITIES as readonly string[]).includes(props.priority)
    ? props.priority
    : "P3",
});
const severityOptions = ESCALATE_SEVERITIES.map((p) => ({
  label: t("siem.cases.priorityOption", { p, level: t(toneLabelKey(toneOfPriority(p))) }),
  value: p,
}));

const targets = useQuery(() => ({
  ...escalationTargetsQuery(org.value),
  enabled: props.open && props.canLink && !!org.value,
}));
const targetList = computed(() => targets.data.value ?? []);
const targetOptions = computed(() =>
  targetList.value.map((i) => ({
    label: raw(`${i.severity} · ${i.title || i.id}`),
    value: i.id,
    searchText: `${i.title ?? ""} ${i.id}`,
  })),
);
const linkHint = computed<I18nText>(() => {
  if (targets.isLoading.value) return t("siem.cases.escalate.linkHintLoading");
  if (targets.isError.value) return t("siem.cases.escalate.loadFailed");
  const n = targetList.value.length;
  return n ? t("siem.cases.escalate.linkHint", { n }, n) : t("siem.cases.escalate.linkHintNone");
});

const escalate = useMutation(() => escalateCaseMutation(org.value));
const failure = ref<I18nText | null>(null);

const form = useOForm<EscalateValues>({
  defaultValues: defaults(),
  schema,
  onSubmit: async (value) => onSubmit(value),
});
watch(
  () => props.open,
  (isOpen, wasOpen) => {
    if (isOpen && !wasOpen) {
      form.reset(defaults());
      failure.value = null;
    }
  },
);
const mode = form.useStore((s: any) => String(s.values.mode ?? ESCALATE_NEW));
const granted = (m: string) => (m === ESCALATE_NEW ? props.canOpenNew : props.canLink);
// The parent keeps the dialog mounted when grants change, so the chosen mode can lose its grant.
watch(
  () => [props.canOpenNew, props.canLink],
  () => {
    const next = props.canOpenNew ? ESCALATE_NEW : ESCALATE_LINK;
    if (granted(mode.value) || !granted(next)) return;
    form.setFieldValue("mode", next);
    form.setFieldValue("incident", "");
  },
);

async function onSubmit(value: EscalateValues) {
  const parsed = schema.parse(value);
  if (!granted(parsed.mode)) {
    failure.value = t("siem.cases.escalate.forbidden");
    return;
  }
  failure.value = null;
  try {
    const result = await escalate.mutateAsync({ caseId: props.caseId, body: escalateBody(parsed) });
    const title = result.created
      ? parsed.title
      : targetList.value.find((i) => i.id === result.incident_id)?.title;
    const key = result.created
      ? "siem.cases.escalate.created"
      : parsed.mode === ESCALATE_LINK
        ? "siem.cases.escalate.linked"
        : "siem.cases.escalate.already";
    toast({ variant: "success", message: t(key, { name: linkedName(t, "escalatedTo", title) }) });
    emit("escalated", result);
    emit("update:open", false);
  } catch (err) {
    const status = (err as { response?: { status?: number } })?.response?.status;
    failure.value = t(escalateErrorKey(status));
  }
}
</script>

<template>
  <ODialog
    :open="open"
    size="md"
    :title="t('siem.cases.escalate.title')"
    :form-id="FORM_ID"
    :primary-button-label="t('siem.cases.escalate.submit')"
    :primary-button-loading="escalate.isPending.value"
    :secondary-button-label="t('siem.cases.escalate.cancel')"
    data-test="security-case-escalate-dialog"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <OForm v-if="open" :id="FORM_ID" :form="form" class="flex flex-col gap-5">
      <OBanner
        v-if="failure"
        variant="error-soft"
        icon="error-outline"
        dense
        data-test="security-case-escalate-error"
        >{{ failure }}</OBanner
      >
      <OFormRadioGroup
        name="mode"
        :label="t('siem.cases.escalate.mode')"
        orientation="vertical"
        class="flex flex-col gap-2"
        data-test="security-case-escalate-mode"
      >
        <ORadio
          v-if="canOpenNew"
          :value="ESCALATE_NEW"
          variant="card"
          data-test="security-case-escalate-new"
        >
          <template #label>
            <span class="flex flex-col gap-1">
              <span>{{ t("siem.cases.escalate.newOption") }}</span>
              <span class="text-text-secondary text-xs font-normal">{{
                t("siem.cases.escalate.newHint")
              }}</span>
            </span>
          </template>
        </ORadio>
        <ORadio
          v-if="canLink"
          :value="ESCALATE_LINK"
          variant="card"
          :disabled="!targetList.length"
          data-test="security-case-escalate-link"
        >
          <template #label>
            <span class="flex flex-col gap-1">
              <span>{{ t("siem.cases.escalate.linkOption") }}</span>
              <span
                class="text-xs font-normal"
                :class="targets.isError.value ? 'text-status-error-text' : 'text-text-secondary'"
                data-test="security-case-escalate-link-hint"
                >{{ linkHint }}</span
              >
            </span>
          </template>
        </ORadio>
      </OFormRadioGroup>
      <OFormSelect
        v-if="mode === ESCALATE_LINK"
        name="incident"
        :label="t('siem.cases.escalate.incident')"
        :placeholder="t('siem.cases.escalate.incidentPlaceholder')"
        :options="targetOptions"
        searchable
        required
        data-test="security-case-escalate-incident"
      />
      <div v-else class="flex flex-col gap-4">
        <OFormInput
          name="title"
          :label="t('siem.cases.escalate.titleLabel')"
          required
          data-test="security-case-escalate-title"
        />
        <OFormSelect
          name="severity"
          :label="t('siem.cases.escalate.severityLabel')"
          :options="severityOptions"
          :help-text="t('siem.cases.escalate.severityHint')"
          required
          data-test="security-case-escalate-severity"
        />
      </div>
      <p class="bg-surface-subtle rounded-surface text-text-body px-3 py-2 text-sm">
        {{ t("siem.cases.escalate.note") }}
      </p>
    </OForm>
  </ODialog>
</template>
