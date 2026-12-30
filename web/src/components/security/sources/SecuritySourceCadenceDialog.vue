<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useStore } from "vuex";
import { useMutation } from "@tanstack/vue-query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormRadioGroup from "@/lib/forms/Radio/OFormRadioGroup.vue";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import type { SilenceView } from "@/services/securitySources";
import { setCadenceMutation } from "@/services/securitySources.queries";
import { MAX_GAP_MINUTES, MIN_GAP_MINUTES, expectedText } from "@/utils/security/silence";
import {
  CADENCE_LEARNED,
  CADENCE_OVERRIDE,
  cadenceMinutes,
  makeCadenceSchema,
  type CadenceValues,
} from "./SecuritySourceSilence.schema";

const props = defineProps<{
  open: boolean;
  stream: string;
  /** The stored override in minutes; null or absent while the cadence is learned. */
  gapMinutes?: number | null;
  view?: SilenceView;
}>();
const emit = defineEmits<{ "update:open": [open: boolean] }>();

const { t } = useI18nTyped();
const store = useStore();
const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
const FORM_ID = "security-source-cadence-form";
const schema = makeCadenceSchema(t);
const save = useMutation(() => setCadenceMutation(org.value));
const saveError = ref<I18nText | null>(null);

const defaults = computed<CadenceValues>(() => ({
  mode: props.gapMinutes ? CADENCE_OVERRIDE : CADENCE_LEARNED,
  minutes: props.gapMinutes ?? props.view?.expected_gap_minutes ?? 60,
}));
const current = computed(() => (props.view ? expectedText(t, props.view) : null));

watch(
  () => props.open,
  (open) => {
    if (open) saveError.value = null;
  },
);

async function onSubmit(value: CadenceValues) {
  saveError.value = null;
  try {
    await save.mutateAsync({ stream: props.stream, minutes: cadenceMinutes(value) });
  } catch (err) {
    const message = (err as { response?: { data?: { message?: string } } })?.response?.data
      ?.message;
    saveError.value = raw(message) || t("siem.sources.silence.saveFailed");
    return;
  }
  toast({ variant: "success", message: t("siem.sources.silence.saved") });
  emit("update:open", false);
}
</script>

<template>
  <ODialog
    :open="open"
    size="sm"
    :title="t('siem.sources.silence.editTitle', { stream })"
    :form-id="FORM_ID"
    :primary-button-label="t('siem.sources.silence.save')"
    :secondary-button-label="t('siem.sources.cancel')"
    data-test="security-source-cadence-dialog"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <OForm
      v-if="open"
      :id="FORM_ID"
      :schema="schema"
      :default-values="defaults"
      class="flex flex-col gap-5"
      @submit="onSubmit"
    >
      <OBanner
        v-if="saveError"
        variant="error-soft"
        icon="error-outline"
        dense
        data-test="security-source-cadence-error"
        >{{ saveError }}</OBanner
      >
      <span
        v-if="current"
        class="text-text-secondary text-xs"
        data-test="security-source-cadence-now"
        >{{ current }}</span
      >
      <OFormRadioGroup
        name="mode"
        :label="t('siem.sources.silence.mode')"
        orientation="vertical"
        class="flex flex-col gap-2"
        data-test="security-source-cadence-mode"
      >
        <ORadio :value="CADENCE_LEARNED" variant="card" data-test="security-source-cadence-learned">
          <template #label>
            <span class="flex flex-col gap-1">
              <span>{{ t("siem.sources.silence.modeLearned") }}</span>
              <span class="text-text-secondary text-xs font-normal">{{
                t("siem.sources.silence.modeLearnedHint")
              }}</span>
            </span>
          </template>
        </ORadio>
        <ORadio
          :value="CADENCE_OVERRIDE"
          variant="card"
          data-test="security-source-cadence-override"
        >
          <template #label>
            <span class="flex flex-col gap-1">
              <span>{{ t("siem.sources.silence.modeOverride") }}</span>
              <span class="text-text-secondary text-xs font-normal">{{
                t("siem.sources.silence.modeOverrideHint")
              }}</span>
            </span>
          </template>
        </ORadio>
      </OFormRadioGroup>
      <OFormInput
        name="minutes"
        type="number"
        :min="MIN_GAP_MINUTES"
        :max="MAX_GAP_MINUTES"
        :label="t('siem.sources.silence.minutesLabel')"
        :suffix="t('siem.sources.silence.minutes')"
        data-test="security-source-cadence-minutes"
      />
    </OForm>
  </ODialog>
</template>
