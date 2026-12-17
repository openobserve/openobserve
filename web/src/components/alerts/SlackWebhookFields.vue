<!-- Copyright 2026 OpenObserve Inc. -->

<script setup lang="ts">
import { computed, inject, ref, watch } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import { FORM_CONTEXT_KEY } from "@/lib/forms/Form/OForm.types";
import SecretRefFormInput from "@/components/secrets/SecretRefFormInput.vue";
import { suggestSecretName } from "@/components/secrets/SecretQuickCreate.schema";
import { hasRef } from "@/components/secrets/secretRefs";
import { useI18nTyped } from "@/types/i18n";

type FormState = { values: { name?: string; credentials?: Record<string, unknown> } };

withDefaults(
  defineProps<{
    showChannel?: boolean;
    showSecretNote?: boolean;
  }>(),
  {
    showChannel: true,
    showSecretNote: false,
  },
);

const { t } = useI18nTyped();
const form = inject(FORM_CONTEXT_KEY, null);
const revealed = ref(false);
const root = ref<HTMLElement | null>(null);

const webhookStore = form?.useStore((s: FormState) => s.values.credentials?.webhookUrl);
const nameStore = form?.useStore((s: FormState) => s.values.name);
const webhookUrl = computed(() => String(webhookStore?.value ?? ""));
const suggestedName = computed(() =>
  suggestSecretName(String(nameStore?.value ?? "") || "slack", "webhook"),
);

// A ref is not a secret, so a webhook holding one stays shown with the inline highlight.
watch(
  webhookUrl,
  (value) => {
    if (hasRef(value)) revealed.value = true;
  },
  { immediate: true },
);

const focusWebhook = (): void => {
  root.value?.querySelector<HTMLInputElement>("input")?.focus();
};

defineExpose({ focusWebhook });
</script>

<template>
  <div ref="root" class="flex w-full flex-col gap-3" data-test="slack-webhook-fields">
    <div class="w-full max-w-160">
      <SecretRefFormInput
        name="credentials.webhookUrl"
        kind="url"
        :masked="!revealed"
        :label="t('alerts.prebuiltDestinations.slackWebhookUrl')"
        required
        :help-text="t('alerts.prebuiltDestinations.slackWebhookUrlHelp')"
        :suggested-name="suggestedName"
        data-test="slack-webhook-url-input"
      >
        <template #action>
          <OButton
            v-if="!hasRef(webhookUrl)"
            data-test="slack-webhook-toggle-visibility"
            variant="ghost-muted"
            size="icon-sm"
            :aria-label="
              revealed
                ? t('alert_destinations.slackOAuth.hideWebhook')
                : t('alert_destinations.slackOAuth.revealWebhook')
            "
            :aria-pressed="revealed"
            @click="revealed = !revealed"
          >
            <OIcon :name="revealed ? 'visibility-off' : 'visibility'" size="sm" />
          </OButton>
        </template>
      </SecretRefFormInput>
    </div>

    <div v-if="showChannel" class="w-full max-w-160">
      <OFormInput
        name="credentials.channel"
        data-test="slack-channel-input"
        :label="t('alerts.prebuiltDestinations.slackChannel')"
        :help-text="t('alerts.prebuiltDestinations.slackChannelHelp')"
      />
    </div>

    <OBanner
      v-if="showSecretNote"
      variant="warning"
      dense
      icon="lock"
      data-test="slack-webhook-secret-note"
    >
      {{ t("alert_destinations.slackOAuth.webhookSecretNote") }}
    </OBanner>
  </div>
</template>
