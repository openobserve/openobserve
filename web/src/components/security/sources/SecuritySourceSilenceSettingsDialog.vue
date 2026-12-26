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
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import destinationService from "@/services/alert_destination";
import {
  saveSilenceSettingsMutation,
  silenceSettingsQuery,
} from "@/services/securitySources.queries";
import { MAX_SETTLE_MINUTES, MIN_SETTLE_MINUTES } from "@/utils/security/silence";
import {
  makeSilenceSettingsSchema,
  type SilenceSettingsValues,
} from "./SecuritySourceSilence.schema";

const props = defineProps<{
  open: boolean;
  /** Only a Security admin may change where silence episodes go. */
  readOnly?: boolean;
}>();
const emit = defineEmits<{ "update:open": [open: boolean] }>();

const { t } = useI18nTyped();
const store = useStore();
const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
const FORM_ID = "security-source-silence-settings-form";
const schema = makeSilenceSettingsSchema(t);
const settings = useQuery(() => ({
  ...silenceSettingsQuery(org.value),
  enabled: props.open && !!org.value,
}));
const save = useMutation(() => saveSilenceSettingsMutation(org.value));
const saveError = ref<I18nText | null>(null);
const destinations = ref<string[]>([]);
const destinationOptions = computed(() =>
  destinations.value.map((name) => ({ label: raw(name), value: name })),
);

const defaults = computed<SilenceSettingsValues | null>(() => {
  const s = settings.data.value;
  return s
    ? { enabled: s.enabled, destinations: s.destinations, settle_minutes: s.settle_minutes }
    : null;
});

const readOnlyText = computed(() => {
  const d = defaults.value;
  if (!d) return "";
  const destinations = d.destinations.join(", ");
  // The scheduler sends nothing while monitoring is off, whatever destinations are kept.
  if (!d.enabled) {
    return destinations
      ? t("siem.sources.silence.disabledKeeps", { destinations })
      : t("siem.sources.silence.disabled");
  }
  return destinations
    ? t("siem.sources.silence.sendsTo", { destinations })
    : t("siem.sources.silence.noDestinations");
});

async function loadDestinations() {
  try {
    const res = await destinationService.list({
      org_identifier: org.value,
      page_num: 1,
      page_size: 1000,
      sort_by: "name",
      desc: false,
      module: "alert",
    });
    const list = res.data?.list ?? res.data ?? [];
    destinations.value = (Array.isArray(list) ? list : []).map((d: { name: unknown }) =>
      String(d.name),
    );
  } catch {
    destinations.value = [];
  }
}

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    saveError.value = null;
    if (!props.readOnly) void loadDestinations();
  },
  { immediate: true },
);

async function onSubmit(value: SilenceSettingsValues) {
  saveError.value = null;
  try {
    await save.mutateAsync({
      enabled: value.enabled,
      destinations: value.destinations,
      settle_minutes: Number(value.settle_minutes),
    });
  } catch (err) {
    const message = (err as { response?: { data?: { message?: string } } })?.response?.data
      ?.message;
    saveError.value = raw(message) || t("siem.sources.silence.settingsSaveFailed");
    return;
  }
  toast({ variant: "success", message: t("siem.sources.silence.settingsSaved") });
  emit("update:open", false);
}
</script>

<template>
  <ODialog
    :open="open"
    size="sm"
    :title="t('siem.sources.silence.settingsTitle')"
    :form-id="FORM_ID"
    :primary-button-label="readOnly ? undefined : t('siem.sources.silence.save')"
    :primary-button-disabled="!defaults"
    :secondary-button-label="readOnly ? t('common.close') : t('siem.sources.cancel')"
    data-test="security-source-silence-settings"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <div class="flex flex-col gap-4">
      <OBanner
        v-if="saveError"
        variant="error-soft"
        icon="error-outline"
        dense
        data-test="security-source-silence-settings-error"
        >{{ saveError }}</OBanner
      >
      <OBanner
        v-if="!defaults && settings.isError.value"
        variant="error-soft"
        icon="error-outline"
        dense
        data-test="security-source-silence-settings-load-error"
      >
        {{ t("siem.sources.silence.settingsLoadFailed") }}
        <template #actions>
          <OButton
            variant="outline"
            size="sm"
            icon-left="refresh"
            :loading="settings.isFetching.value"
            data-test="security-source-silence-settings-retry"
            @click="settings.refetch()"
            >{{ t("common.retry") }}</OButton
          >
        </template>
      </OBanner>
      <div v-else-if="!defaults" class="flex justify-center py-6">
        <OSpinner />
      </div>
      <template v-else-if="readOnly">
        <span class="text-text-secondary text-sm" data-test="security-source-silence-read-only">{{
          readOnlyText
        }}</span>
        <span class="text-text-secondary text-xs">{{ t("siem.sources.silence.readOnly") }}</span>
      </template>
      <OForm
        v-else-if="open"
        :id="FORM_ID"
        :schema="schema"
        :default-values="defaults"
        class="flex flex-col gap-5"
        @submit="onSubmit"
      >
        <OFormSwitch
          name="enabled"
          :label="t('siem.sources.silence.enabled')"
          data-test="security-source-silence-enabled"
        />
        <OFormSelect
          name="destinations"
          :options="destinationOptions"
          :label="t('siem.sources.silence.destinations')"
          :help-text="t('siem.sources.silence.destinationsHint')"
          multiple
          data-test="security-source-silence-destinations"
        />
        <OFormInput
          name="settle_minutes"
          type="number"
          :min="MIN_SETTLE_MINUTES"
          :max="MAX_SETTLE_MINUTES"
          :label="t('siem.sources.silence.settleMinutes')"
          :suffix="t('siem.sources.silence.minutes')"
          :help-text="t('siem.sources.silence.settleHint')"
          required
          data-test="security-source-silence-settle"
        />
      </OForm>
    </div>
  </ODialog>
</template>
