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
    data-test="telemetry-advisor-settings-form"
  >
    <OFormSection :title="t('telemetryAdvisor.settings.schedule')">
      <div class="flex flex-col gap-4">
        <p
          v-if="readOnly"
          class="text-text-secondary flex items-start gap-1.5 text-xs"
          data-test="telemetry-advisor-settings-read-only"
        >
          <OIcon name="lock" size="xs" class="mt-0.5 shrink-0" />
          <span>{{ t("telemetryAdvisor.noEditRight") }}</span>
        </p>
        <div class="flex flex-col gap-1">
          <OFormSwitch
            name="enabled"
            size="md"
            label-position="left"
            state-text
            off-tone="neutral"
            :label="t('telemetryAdvisor.settings.enabled')"
            class="w-full justify-between"
            :disabled="readOnly"
            data-test="telemetry-advisor-settings-enabled"
          />
          <OText variant="meta" as="span">{{ t("telemetryAdvisor.settings.enabledHelp") }}</OText>
        </div>
        <OSeparator />
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <OFormSelect
            name="frequency_minutes"
            :label="t('telemetryAdvisor.settings.frequency')"
            :options="frequencyOptions"
            :searchable="false"
            :disabled="readOnly || !values.enabled"
            :help-text="t('telemetryAdvisor.settings.frequencyHelp')"
            data-test="telemetry-advisor-settings-frequency"
          />
          <OFormSelect
            name="window_days"
            :label="t('telemetryAdvisor.settings.window')"
            :options="windowOptions"
            :searchable="false"
            :disabled="readOnly || !values.enabled"
            :help-text="t('telemetryAdvisor.settings.windowHelp')"
            data-test="telemetry-advisor-settings-window"
          />
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <template v-if="!readOnly">
            <OButton
              variant="outline"
              size="sm-action"
              :disabled="!dirty || isSubmitting"
              data-test="telemetry-advisor-settings-discard"
              @click="form.reset()"
            >
              {{ t("telemetryAdvisor.settings.discard") }}
            </OButton>
            <OButton
              variant="primary"
              size="sm-action"
              type="submit"
              :loading="isSubmitting"
              :disabled="!dirty"
              data-test="telemetry-advisor-settings-save"
            >
              {{ t("telemetryAdvisor.settings.save") }}
            </OButton>
          </template>
          <OText
            v-if="savedAt"
            variant="meta"
            as="span"
            :class="{ 'ms-2': !readOnly }"
            data-test="telemetry-advisor-settings-last-saved"
          >
            {{
              t("telemetryAdvisor.settings.lastSaved", { time: raw(formatOrgTime(savedAt / 1000)) })
            }}
          </OText>
        </div>
        <template v-if="$slots.default">
          <OSeparator />
          <slot />
        </template>
      </div>
    </OFormSection>
  </OForm>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useMutation } from "@tanstack/vue-query";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { formatOrgTime } from "@/utils/formatters";
import { serverMessage, type AdvisorConfig } from "@/services/telemetry_advisor";
import { updateAdvisorConfigMutation } from "@/services/telemetry_advisor.queries";
import { useLeaveGuard } from "@/lib/forms/SaveBar/useLeaveGuard";
import analytics from "@/services/product_analytics";
import {
  advisorSettingsSchema,
  changedSettings,
  FREQUENCY_MINUTES,
  WINDOW_DAYS,
  type AdvisorSettingsForm,
} from "./AdvisorSettings.schema";

const props = defineProps<{ config: AdvisorConfig; savedAt: number | null }>();
const emit = defineEmits<{ saved: [updatedAt: number] }>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const update = useMutation(() => updateAdvisorConfigMutation(orgId.value));
const readOnly = computed(() => !props.config.can_edit);

const baseline: AdvisorSettingsForm = {
  enabled: props.config.enabled,
  frequency_minutes: props.config.frequency_minutes,
  window_days: props.config.window_days,
};
const form = useOForm<AdvisorSettingsForm>({
  defaultValues: { ...baseline },
  schema: advisorSettingsSchema,
  onSubmit: save,
});
const values = form.useStore((s) => s.values);
const isSubmitting = form.useStore((s) => s.isSubmitting);
const patch = computed(() => changedSettings(baseline, values.value));
const dirty = computed(() => Object.keys(patch.value).length > 0);

useLeaveGuard(dirty, { onDiscard: () => form.reset() });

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

async function save() {
  try {
    const saved = await update.mutateAsync(patch.value);
    analytics.track("telemetry_advisor_settings_saved");
    emit("saved", saved.updated_at);
    const message = !saved.enabled
      ? t("telemetryAdvisor.settings.savedOff")
      : !baseline.enabled
        ? t("telemetryAdvisor.settings.savedFirstRun")
        : t("telemetryAdvisor.settings.saved");
    toast({ message, variant: "success" });
  } catch (error) {
    toast({
      message: t("telemetryAdvisor.settings.saveFailed", {
        message: raw(serverMessage(error) ?? ""),
      }),
      variant: "error",
    });
  }
}
</script>
