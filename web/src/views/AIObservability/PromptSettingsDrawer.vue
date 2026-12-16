<!-- Copyright 2026 OpenObserve Inc. -->
<template>
  <ODrawer
    :open="open"
    side="right"
    size="lg"
    :title="t('aiObservability.promptManagement.promptSettings')"
    :primary-button-label="ready ? t('aiObservability.promptManagement.saveSettings') : undefined"
    :secondary-button-label="t('aiObservability.promptManagement.cancel')"
    form-id="prompt-settings-form"
    data-test="prompt-settings-drawer"
    @update:open="requestClose"
    @click:secondary="requestClose(false)"
  >
    <div v-if="loading" role="status" class="flex flex-col gap-4">
      <OSkeleton class="h-12" /><OSkeleton class="h-24" />
    </div>
    <OEmptyState
      v-else-if="loadError"
      preset="load-error"
      size="block"
      :description="loadError"
      @action="load"
    />
    <OForm v-else-if="ready" id="prompt-settings-form" :form="form" class="flex flex-col gap-5">
      <OFormSelect
        name="protectedLabels"
        :label="t('aiObservability.promptManagement.protectedLabels')"
        :options="protectedLabelOptions"
        multiple
        searchable
        creatable
        data-test="prompt-settings-protected-labels"
        @create="addProtectedLabel"
      >
        <template #tooltip>
          <OTooltip
            :content="t('aiObservability.promptManagement.protectedLabelsHelp')"
            max-width="20rem"
          />
        </template>
      </OFormSelect>
      <OFormSwitch
        name="webhookEnabled"
        :label="t('aiObservability.promptManagement.webhook')"
        data-test="prompt-settings-webhook-enabled"
      />
      <template v-if="values.webhookEnabled">
        <OFormInput
          name="endpoint"
          :label="t('aiObservability.promptManagement.endpoint')"
          :placeholder="raw('https://example.com/openobserve/prompts')"
          required
          data-test="prompt-settings-webhook-endpoint"
        />
        <OFormSelect
          name="events"
          :label="t('aiObservability.promptManagement.subscriptions')"
          :options="eventOptions"
          multiple
          required
          data-test="prompt-settings-webhook-events"
        />
        <ODescriptionList>
          <ODescriptionItem :label="t('aiObservability.promptManagement.signingSecret')">
            <span class="inline-flex items-center gap-1.5">
              <OIcon :name="secretConfigured ? 'lock' : 'lock-open'" size="sm" />
              {{
                secretConfigured
                  ? t("aiObservability.promptManagement.secretConfigured")
                  : t("aiObservability.promptManagement.secretNotConfigured")
              }}
            </span>
          </ODescriptionItem>
        </ODescriptionList>
        <OFormInput
          name="secret"
          type="password"
          :label="t('aiObservability.promptManagement.rotateSigningSecret')"
          autocomplete="new-password"
          data-test="prompt-settings-secret"
        >
          <template #tooltip>
            <OTooltip
              :content="t('aiObservability.promptManagement.rotateSigningSecretHelp')"
              max-width="20rem"
            />
          </template>
        </OFormInput>
      </template>
      <OBanner v-if="saveError" variant="error" dense data-test="prompt-settings-save-error">
        {{ saveError }}
      </OBanner>
    </OForm>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import analytics from "@/services/product_analytics";
import { useMutation } from "@tanstack/vue-query";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import ODescriptionList from "@/lib/lists/DescriptionList/ODescriptionList.vue";
import ODescriptionItem from "@/lib/lists/DescriptionList/ODescriptionItem.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { promptErrorText } from "./promptUx";
import { isPromptLabelName } from "./PromptLabel.schema";
import {
  makePromptSettingsSchema,
  promptSettingsDefaults,
  type PromptSettingsForm,
} from "./PromptSettings.schema";
import {
  updatePromptSettingsMutation,
  rotatePromptSecretMutation,
} from "@/services/llm-prompts.service.queries";
import llmPromptsService, {
  type PromptSettings,
  type PromptWebhookEvent,
} from "@/services/llm-prompts.service";

const { t } = useI18nTyped();
const props = defineProps<{ open: boolean; orgId: string }>();
const emit = defineEmits<{ "update:open": [open: boolean]; updated: [settings: PromptSettings] }>();
const form = useOForm<PromptSettingsForm>({
  defaultValues: promptSettingsDefaults(),
  schema: makePromptSettingsSchema(t),
  onSubmit: save,
});
const values = form.useStore((state) => state.values);
const saving = form.useStore((state) => state.isSubmitting);
const loading = ref(false);
const ready = ref(false);
const loadError = ref<I18nText>();
const saveError = ref<I18nText>();
const secretConfigured = ref(false);
const updateSettings = useMutation(() => updatePromptSettingsMutation(props.orgId));
const rotateSecret = useMutation(() => rotatePromptSecretMutation(props.orgId));
let loadGeneration = 0;
const protectedLabelOptions = computed(() =>
  [...new Set(["production", "staging", ...values.value.protectedLabels])].map((value) => ({
    label: raw(value),
    value,
  })),
);
const eventOptions: Array<{ label: I18nText; value: PromptWebhookEvent }> = [
  {
    label: t("aiObservability.promptManagement.webhookEvent.versionCreated"),
    value: "version_created",
  },
  { label: t("aiObservability.promptManagement.webhookEvent.labelMoved"), value: "label_moved" },
  {
    label: t("aiObservability.promptManagement.webhookEvent.labelDeleted"),
    value: "label_deleted",
  },
  { label: t("aiObservability.promptManagement.webhookEvent.promptArchived"), value: "archived" },
];

function addProtectedLabel(value: string) {
  const name = value.trim();
  if (name === "latest" || !isPromptLabelName(name)) {
    toast({
      variant: "error",
      message: t("aiObservability.promptManagement.protectedLabelsInvalid"),
    });
    return;
  }
  form.setFieldValue("protectedLabels", [...new Set([...values.value.protectedLabels, name])]);
}

async function load() {
  const generation = ++loadGeneration;
  ready.value = false;
  saveError.value = undefined;
  loadError.value = undefined;
  form.reset(promptSettingsDefaults());
  if (!props.open || !props.orgId) {
    loading.value = false;
    return;
  }
  loading.value = true;
  try {
    // This read-modify-write form must start from the current server settings.
    const settings = await llmPromptsService.getSettings(props.orgId);
    if (generation !== loadGeneration) return;
    form.reset(promptSettingsDefaults(settings));
    secretConfigured.value = Boolean(settings.webhook?.secretConfigured);
    ready.value = true;
  } catch (error: unknown) {
    if (generation === loadGeneration)
      loadError.value = promptErrorText(
        error,
        t("aiObservability.promptManagement.settingsLoadError"),
      );
  } finally {
    if (generation === loadGeneration) loading.value = false;
  }
}

function requestClose(open: boolean) {
  if (open || saving.value) return;
  emit("update:open", false);
}

async function save(value: PromptSettingsForm) {
  if (!ready.value) return;
  const orgId = props.orgId;
  saveError.value = undefined;
  let saved: PromptSettings | undefined;
  try {
    saved = await updateSettings.mutateAsync({
      protectedLabels: value.protectedLabels.map((label) => label.trim()),
      webhook: value.webhookEnabled
        ? { endpoint: value.endpoint.trim(), events: value.events }
        : null,
    });
    if (props.orgId !== orgId) return;
    emit("updated", saved);
    if (value.webhookEnabled && value.secret) {
      const rotated = await rotateSecret.mutateAsync(value.secret);
      if (props.orgId !== orgId) return;
      secretConfigured.value = rotated.secretConfigured;
      if (saved.webhook)
        saved = {
          ...saved,
          webhook: { ...saved.webhook, secretConfigured: rotated.secretConfigured },
        };
      emit("updated", saved);
    }
    analytics.track("llm_prompt_settings_updated", {
      protected_label_count: value.protectedLabels.length,
      webhook_enabled: value.webhookEnabled,
    });
    form.reset(promptSettingsDefaults(saved));
    emit("update:open", false);
    toast({ variant: "success", message: t("aiObservability.promptManagement.settingsSaved") });
  } catch (error: unknown) {
    if (props.orgId !== orgId) return;
    saveError.value = saved
      ? t("aiObservability.promptManagement.secretSavePartial")
      : promptErrorText(error, t("aiObservability.promptManagement.settingsSaveError"));
  }
}

watch(() => [props.open, props.orgId], load, { immediate: true });
</script>
