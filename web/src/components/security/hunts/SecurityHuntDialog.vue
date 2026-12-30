<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- A hunt arrives with the queries it was saved from; the form names it and decides when it runs. -->
<script setup lang="ts">
import { computed, watch } from "vue";
import { useMutation } from "@tanstack/vue-query";
import { raw, useI18nTyped } from "@/types/i18n";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import OFormTagInput from "@/lib/forms/TagInput/OFormTagInput.vue";
import OFormRadioGroup from "@/lib/forms/Radio/OFormRadioGroup.vue";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import { toast } from "@/lib/feedback/Toast/useToast";
import analytics from "@/services/product_analytics";
import type { Hunt, HuntDraft } from "@/services/securityHunts";
import { createHuntMutation, updateHuntMutation } from "@/services/securityHunts.queries";
import { periodOfMinutes } from "@/utils/security/hunts";
import {
  FIXED_RANGE,
  HUNT_OUTCOMES,
  HUNT_STATUSES,
  RANGE_MINUTES,
  SCHEDULE_MINUTES,
  draftOf,
  huntFormValues,
  makeHuntSchema,
  type HuntFormValues,
} from "./SecurityHuntDialog.schema";

const props = defineProps<{
  open: boolean;
  orgId: string;
  /** What a new hunt starts from: the Events query or a template. */
  draft?: HuntDraft | null;
  /** Edits this hunt in place instead of creating one. */
  hunt?: Hunt | null;
}>();
const emit = defineEmits<{ "update:open": [open: boolean]; saved: [hunt: Hunt] }>();

const { t } = useI18nTyped();
const FORM_ID = "security-hunt-form";
const EMPTY: HuntDraft = {
  name: "",
  hypothesis: "",
  techniques: [],
  status: "active",
  outcome: null,
  timeRange: { relativeMinutes: 1440 },
  queries: [],
  schedule: null,
  templateId: null,
};
const base = computed<HuntDraft>(() => props.hunt ?? props.draft ?? EMPTY);
const editing = computed(() => !!props.hunt);
const schema = makeHuntSchema(t, () => base.value.queries.map((q) => q.kind));

const create = useMutation(computed(() => createHuntMutation(props.orgId)));
const update = useMutation(computed(() => updateHuntMutation(props.orgId)));

const form = useOForm<HuntFormValues>({
  defaultValues: huntFormValues(base.value),
  schema,
  onSubmit: async (value) => save(value),
});
watch(
  () => props.open,
  (isOpen, wasOpen) => {
    if (isOpen && !wasOpen) form.reset(huntFormValues(base.value));
  },
);
const status = form.useStore((s: { values: HuntFormValues }) => s.values.status);
const scheduled = form.useStore((s: { values: HuntFormValues }) => s.values.scheduled);

const rangeLabel = (minutes: number) => {
  const period = periodOfMinutes(minutes);
  const n = Number(period.slice(0, -1));
  const unit = period.slice(-1) as "m" | "h" | "d";
  return t(`siem.hunts.form.range.${unit}`, { n }, n);
};
const rangeOptions = computed(() => {
  const own = base.value.timeRange;
  const minutes = new Set(RANGE_MINUTES);
  if ("relativeMinutes" in own) minutes.add(own.relativeMinutes);
  const relative = [...minutes]
    .sort((a, b) => a - b)
    .map((m) => ({ label: rangeLabel(m), value: m }));
  return "relativeMinutes" in own
    ? relative
    : [{ label: t("siem.hunts.form.range.fixed"), value: FIXED_RANGE }, ...relative];
});
const statusOptions = computed(() =>
  HUNT_STATUSES.map((s) => ({ label: t(`siem.hunts.status.${s}`), value: s })),
);
const outcomeOptions = computed(() =>
  HUNT_OUTCOMES.map((o) => ({ label: t(`siem.hunts.outcome.${o}`), value: o })),
);
const intervalOptions = computed(() =>
  SCHEDULE_MINUTES.map((m) => ({ label: rangeLabel(m), value: m })),
);

async function save(value: HuntFormValues) {
  const draft = draftOf(schema.parse(value) as HuntFormValues, base.value);
  try {
    const saved = props.hunt
      ? await update.mutateAsync({ id: props.hunt.id, draft })
      : await create.mutateAsync(draft);
    analytics.track(props.hunt ? "security_hunt_updated" : "security_hunt_created", {
      queries: draft.queries.length,
      scheduled: !!draft.schedule,
      from_template: !!draft.templateId,
    });
    toast({
      variant: "success",
      message: props.hunt
        ? t("siem.hunts.toast.updated", { name: draft.name })
        : t("siem.hunts.toast.created", { name: draft.name }),
    });
    emit("saved", saved);
    emit("update:open", false);
  } catch (e) {
    const data = (e as { response?: { data?: { message?: string } } })?.response?.data;
    toast({ variant: "error", message: raw(data?.message) || t("siem.hunts.toast.saveFailed") });
  }
}
</script>

<template>
  <ODialog
    :open="open"
    size="lg"
    :title="editing ? t('siem.hunts.form.editTitle') : t('siem.hunts.form.newTitle')"
    :sub-title="t('siem.hunts.form.subtitle')"
    :form-id="FORM_ID"
    :primary-button-label="editing ? t('siem.hunts.form.save') : t('siem.hunts.form.create')"
    :secondary-button-label="t('siem.hunts.cancel')"
    :primary-button-disabled="!base.queries.length"
    data-test="security-hunt-dialog"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <OForm v-if="open" :id="FORM_ID" :form="form" class="flex flex-col gap-5">
      <OFormInput
        name="name"
        :label="t('siem.hunts.form.name')"
        required
        data-test="security-hunt-name"
      />
      <OFormTextarea
        name="hypothesis"
        :label="t('siem.hunts.form.hypothesis')"
        :placeholder="t('siem.hunts.form.hypothesisPlaceholder')"
        :rows="3"
        data-test="security-hunt-hypothesis"
      />
      <OFormTagInput
        name="techniques"
        :label="t('siem.hunts.form.techniques')"
        :placeholder="t('siem.hunts.form.techniquesPlaceholder')"
        data-test="security-hunt-techniques"
      />
      <div class="grid grid-cols-1 gap-3 md:grid-cols-3">
        <OFormSelect
          name="status"
          :label="t('siem.hunts.form.status')"
          :options="statusOptions"
          data-test="security-hunt-status"
        />
        <OFormSelect
          v-if="status === 'closed'"
          name="outcome"
          :label="t('siem.hunts.form.outcome')"
          :options="outcomeOptions"
          required
          data-test="security-hunt-outcome"
        />
        <OFormSelect
          name="rangeMinutes"
          :label="t('siem.hunts.form.timeRange')"
          :options="rangeOptions"
          data-test="security-hunt-range"
        />
      </div>

      <div class="flex flex-col gap-2" data-test="security-hunt-queries">
        <span class="text-text-label text-sm font-medium">{{
          t("siem.hunts.form.queries", { n: base.queries.length }, base.queries.length)
        }}</span>
        <OBanner v-if="!base.queries.length" variant="info" icon="info-outline" dense>
          {{ t("siem.hunts.form.noQueries") }}
        </OBanner>
        <div
          v-for="(q, i) in base.queries"
          :key="i"
          class="border-border-default rounded-default flex flex-col gap-2 border p-3"
          :data-test="`security-hunt-query-${i}`"
        >
          <div class="flex min-w-0 items-center gap-2">
            <OTag variant="default-soft" size="xs">{{ t(`siem.hunts.queryKind.${q.kind}`) }}</OTag>
            <span v-if="q.label" class="text-text-heading truncate text-sm">{{ q.label }}</span>
            <span
              v-if="q.kind === 'cross'"
              class="text-text-secondary truncate font-mono text-xs"
              >{{
                t("siem.hunts.crossSummary", {
                  kind: t(`siem.events.hunt.kind.${q.query.kind}`),
                  value: q.query.value,
                  n: q.plans.length,
                })
              }}</span
            >
            <span v-else-if="q.stream" class="text-text-secondary truncate font-mono text-xs">{{
              q.stream
            }}</span>
          </div>
          <OFormTextarea
            v-if="q.kind === 'sql'"
            :name="`sqls[${i}]`"
            :aria-label="t('siem.hunts.form.sql')"
            :rows="4"
            class="font-mono"
            :data-test="`security-hunt-sql-${i}`"
          />
        </div>
      </div>

      <div class="flex flex-col gap-3">
        <OFormSwitch
          name="scheduled"
          :label="t('siem.hunts.form.schedule')"
          data-test="security-hunt-scheduled"
        />
        <template v-if="scheduled">
          <span class="text-text-secondary text-xs">{{ t("siem.hunts.form.scheduleHint") }}</span>
          <OFormSelect
            name="intervalMinutes"
            :label="t('siem.hunts.form.interval')"
            :options="intervalOptions"
            data-test="security-hunt-interval"
          />
          <OFormRadioGroup
            name="onNew"
            :label="t('siem.hunts.form.onNew')"
            orientation="vertical"
            class="flex flex-col gap-2"
            data-test="security-hunt-on-new"
          >
            <ORadio value="notify" data-test="security-hunt-on-new-notify">
              <template #label>{{ t("siem.hunts.onNew.notify") }}</template>
            </ORadio>
            <ORadio value="case" data-test="security-hunt-on-new-case">
              <template #label>{{ t("siem.hunts.onNew.case") }}</template>
            </ORadio>
          </OFormRadioGroup>
        </template>
      </div>
    </OForm>
  </ODialog>
</template>
