<!-- Copyright 2026 OpenObserve Inc. -->
<!-- Paid-usage consent rendered in place of the chat input, like O2AIConfirmDialog. -->
<template>
  <OCard
    variant="outlined"
    class="mb-2 w-full gap-3.5 px-4 pt-4 pb-3.5"
    data-test="o2-ai-paid-usage-consent"
  >
    <div class="text-text-heading text-sm font-semibold">
      {{ t("paidUsage.consentTitle") }}
    </div>

    <PaidOverageConsentBody />

    <div class="border-border-default flex justify-end gap-2 border-t pt-3.5">
      <OButton
        variant="outline"
        size="sm"
        :disabled="isSubmitting"
        data-test="o2-ai-paid-usage-consent-cancel"
        @click="decline"
      >
        {{ t("common.cancel") }}
      </OButton>
      <OButton
        v-if="canEnable"
        variant="primary"
        size="sm"
        :disabled="!acknowledgementChecked"
        :loading="isSubmitting"
        data-test="o2-ai-paid-usage-consent-enable"
        @click="accept"
      >
        {{ t("paidUsage.enablePaidUsage") }}
      </OButton>
    </div>
  </OCard>
</template>

<script setup lang="ts">
import OButton from "@/lib/core/Button/OButton.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import PaidOverageConsentBody from "@/components/PaidOverageConsentBody.vue";
import { useI18nTyped } from "@/types/i18n";
import { usePaidOverageConsent } from "@/composables/usePaidOverageConsent";

const { t } = useI18nTyped();
const { acknowledgementChecked, isSubmitting, canEnable, accept, decline } =
  usePaidOverageConsent();
</script>
