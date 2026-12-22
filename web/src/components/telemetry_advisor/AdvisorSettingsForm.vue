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
  <OForm
    id="telemetry-advisor-settings-form"
    :form="form"
    class="flex min-h-0 flex-1 flex-col"
    data-test="telemetry-advisor-settings-form"
  >
    <ConstrainedPage
      size="lg"
      align="left"
      :padded="false"
      class="px-page-edge min-h-0 flex-1 py-3"
    >
      <div class="flex flex-col gap-4">
        <p
          v-if="readOnly"
          class="text-text-secondary flex items-start gap-1.5 text-xs"
          data-test="telemetry-advisor-settings-read-only"
        >
          <OIcon name="lock" size="xs" class="mt-0.5 shrink-0" />
          <span>{{ t("telemetryAdvisor.noEditRight") }}</span>
        </p>
        <OFormSection
          variant="plain"
          :title="t('telemetryAdvisor.settings.schedule')"
          :description="t('telemetryAdvisor.settings.scheduleHelp')"
          data-test="telemetry-advisor-settings-schedule-section"
        >
          <template v-if="savedAt" #actions>
            <OText variant="meta" as="span" data-test="telemetry-advisor-settings-last-saved">
              {{
                t("telemetryAdvisor.settings.lastSaved", {
                  time: raw(formatOrgTime(savedAt / 1000)),
                })
              }}
            </OText>
          </template>
          <OSettingRow
            control-at="end"
            name="enabled"
            :label="t('telemetryAdvisor.settings.enabled')"
            :description="t('telemetryAdvisor.settings.enabledHelp')"
            :loading="!config"
            data-test="telemetry-advisor-settings-enabled-row"
          >
            <OFormSwitch
              name="enabled"
              off-tone="neutral"
              state-text
              :aria-label="t('telemetryAdvisor.settings.enabled')"
              :disabled="readOnly"
              data-test="telemetry-advisor-settings-enabled"
            />
          </OSettingRow>
          <OSettingRow
            control-at="end"
            name="frequency_minutes"
            :label="t('telemetryAdvisor.settings.frequency')"
            :description="t('telemetryAdvisor.settings.frequencyHelp')"
            :loading="!config"
            data-test="telemetry-advisor-settings-frequency-row"
          >
            <OFormSelect
              name="frequency_minutes"
              :aria-label="t('telemetryAdvisor.settings.frequency')"
              :options="frequencyOptions"
              :searchable="false"
              :disabled="readOnly || !values.enabled"
              data-test="telemetry-advisor-settings-frequency"
            />
          </OSettingRow>
          <OSettingRow
            control-at="end"
            name="window_days"
            :label="t('telemetryAdvisor.settings.window')"
            :description="t('telemetryAdvisor.settings.windowHelp')"
            :loading="!config"
            data-test="telemetry-advisor-settings-window-row"
          >
            <OFormSelect
              name="window_days"
              :aria-label="t('telemetryAdvisor.settings.window')"
              :options="windowOptions"
              :searchable="false"
              :disabled="readOnly || !values.enabled"
              data-test="telemetry-advisor-settings-window"
            />
          </OSettingRow>
          <slot name="run" />
        </OFormSection>
        <slot />
      </div>
    </ConstrainedPage>
    <OSaveBar
      v-if="!readOnly"
      class="px-page-edge shrink-0"
      :loaded="!!config"
      data-test="telemetry-advisor-settings-save-bar"
      save-data-test="telemetry-advisor-settings-save"
      discard-data-test="telemetry-advisor-settings-discard"
    />
  </OForm>
</template>

<script setup lang="ts">
import { computed, watch } from "vue";
import { useMutation } from "@tanstack/vue-query";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import ConstrainedPage from "@/components/common/ConstrainedPage.vue";
import OSettingRow from "@/lib/core/SettingRow/OSettingRow.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { formatOrgTime } from "@/utils/formatters";
import { serverMessage, type AdvisorConfig } from "@/services/telemetry_advisor";
import { updateAdvisorConfigMutation } from "@/services/telemetry_advisor.queries";
import OSaveBar from "@/lib/forms/SaveBar/OSaveBar.vue";
import {
  discardFormChanges,
  rebaseSavedValues,
  useFormCounts,
} from "@/lib/forms/SaveBar/formCounts";
import { useLeaveGuard } from "@/lib/forms/SaveBar/useLeaveGuard";
import analytics from "@/services/product_analytics";
import {
  advisorSettingsSchema,
  changedSettings,
  FREQUENCY_MINUTES,
  WINDOW_DAYS,
  type AdvisorSettingsForm,
} from "./AdvisorSettings.schema";

const props = defineProps<{ config: AdvisorConfig | null; savedAt: number | null }>();
const emit = defineEmits<{ saved: [updatedAt: number] }>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const update = useMutation(() => updateAdvisorConfigMutation(orgId.value));
const readOnly = computed(() => !!props.config && !props.config.can_edit);

// The fallbacks only fill the form's shape; rows stay `loading` until the saved values exist.
const toFormValues = (c: AdvisorConfig | null): AdvisorSettingsForm => ({
  enabled: c?.enabled ?? false,
  frequency_minutes: c?.frequency_minutes ?? 1440,
  window_days: c?.window_days ?? 30,
});
const form = useOForm<AdvisorSettingsForm>({
  defaultValues: toFormValues(props.config),
  schema: advisorSettingsSchema,
  validateOn: "leave",
  onSubmit: save,
});
const values = form.useStore((s) => s.values);
const { changes } = useFormCounts(form);

useLeaveGuard(() => changes.value > 0, {
  count: () => changes.value,
  onDiscard: () => discardFormChanges(form),
});

// Saved values that arrive or change under the page replace only what the user has not edited.
watch(
  () => props.config,
  (saved) => {
    if (saved && changes.value === 0) form.reset(toFormValues(saved));
  },
);

const frequencyLabel = (minutes: number): I18nText =>
  minutes < 1440
    ? t("telemetryAdvisor.settings.hours", { count: minutes / 60 }, minutes / 60)
    : t("telemetryAdvisor.settings.days", { count: minutes / 1440 }, minutes / 1440);
const frequencyOptions = FREQUENCY_MINUTES.map((value) => ({
  value,
  label: frequencyLabel(value),
}));
const windowOptions = WINDOW_DAYS.map((value) => ({
  value,
  label: t("telemetryAdvisor.settings.days", { count: value }, value),
}));

async function save(submitted: AdvisorSettingsForm): Promise<void> {
  const savedOrg = orgId.value;
  const baseline = form.options.defaultValues ?? toFormValues(props.config);
  try {
    const saved = await update.mutateAsync(changedSettings(baseline, submitted));
    analytics.track("telemetry_advisor_settings_saved");
    if (orgId.value !== savedOrg) return;
    rebaseSavedValues(form, toFormValues(saved), submitted);
    emit("saved", saved.updated_at);
    const message = !saved.enabled
      ? t("telemetryAdvisor.settings.savedOff")
      : !baseline.enabled
        ? t("telemetryAdvisor.settings.savedFirstRun")
        : t("telemetryAdvisor.settings.saved");
    toast({ message, variant: "success" });
  } catch (error) {
    if (orgId.value !== savedOrg) return;
    toast({
      message: t("telemetryAdvisor.settings.saveFailed", {
        message: raw(serverMessage(error) ?? ""),
      }),
      variant: "error",
    });
  }
}
</script>
