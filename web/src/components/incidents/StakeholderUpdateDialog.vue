<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <ODialog
    :open="open && !readOnly"
    :title="t('alerts.incidents.stakeholderUpdate.draft')"
    :persistent="send.isPending.value"
    size="md"
    @update:open="open = $event"
  >
    <div class="flex flex-col gap-4">
      <OSelect
        :model-value="audience"
        :options="audiences"
        :label="t('alerts.incidents.stakeholderUpdate.audience')"
        :disabled="send.isPending.value"
        @update:model-value="selectAudience"
      />
      <p v-if="draft.isPending.value" role="status" class="text-text-secondary text-sm">
        {{ t("alerts.incidents.stakeholderUpdate.loading") }}
      </p>
      <div v-else-if="draft.isError.value" class="flex items-center gap-2">
        <p role="alert" class="text-badge-error-soft-text text-sm">
          {{ t("alerts.incidents.stakeholderUpdate.draftFailed") }}
        </p>
        <OButton variant="outline" size="sm" @click="draft.refetch()">
          {{ t("alerts.incidents.v2.retry") }}
        </OButton>
      </div>
      <OTextarea
        v-else
        v-model="text"
        :label="t('alerts.incidents.stakeholderUpdate.text')"
        :disabled="send.isPending.value"
        :error="tooLong"
        :error-message="tooLong ? t('alerts.incidents.stakeholderUpdate.textTooLong') : undefined"
        :rows="10"
      />
      <p v-if="error" role="alert" class="text-badge-error-soft-text text-sm">{{ error }}</p>
      <p role="status" class="sr-only">{{ notice }}</p>
    </div>
    <template #footer>
      <div class="flex flex-wrap justify-end gap-2">
        <OButton variant="outline" size="sm-action" :disabled="!canSend" @click="copy">
          {{ t("alerts.incidents.stakeholderUpdate.copy") }}
        </OButton>
        <OButton
          variant="primary"
          size="sm-action"
          data-test="stakeholder-update-send"
          :disabled="!canSend"
          :loading="send.isPending.value"
          @click="sendUpdate"
        >
          {{ t("alerts.incidents.stakeholderUpdate.send") }}
        </OButton>
      </div>
    </template>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { isAxiosError } from "axios";
import OButton from "@/lib/core/Button/OButton.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import type { StatusUpdateAudience } from "@/services/incidents";
import { draftStatusUpdateQuery, sendStatusUpdateMutation } from "@/services/incidents.queries";
import analytics from "@/services/product_analytics";
import { useI18nTyped } from "@/types/i18n";

const props = defineProps<{ org: string; incidentId: string; readOnly?: boolean }>();
const open = defineModel<boolean>({ default: false });
const emit = defineEmits<{ sent: [at: number] }>();
const { t } = useI18nTyped();
const audience = ref<StatusUpdateAudience>("team");
const audiences = [
  { value: "team", label: t("alerts.incidents.stakeholderUpdate.team") },
  { value: "leadership", label: t("alerts.incidents.stakeholderUpdate.leadership") },
];
const edits = ref<Partial<Record<StatusUpdateAudience, string>>>({});
const error = ref<string>();
const notice = ref("");
const draft = useQuery(() => ({
  ...draftStatusUpdateQuery(props.org, props.incidentId, audience.value),
  enabled: open.value && !props.readOnly,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
}));
const text = computed({
  get: () => edits.value[audience.value] ?? draft.data.value?.text ?? "",
  set: (value: string) => {
    edits.value[audience.value] = value;
  },
});
const send = useMutation(() => sendStatusUpdateMutation(props.org, props.incidentId));
const tooLong = computed(() => Array.from(text.value).length > 4_000);
const canSend = computed(
  () =>
    open.value && !props.readOnly && !send.isPending.value && !!text.value.trim() && !tooLong.value,
);

watch(open, (value) => {
  if (value) return;
  audience.value = "team";
  edits.value = {};
  error.value = undefined;
  notice.value = "";
});

function selectAudience(value: unknown) {
  if (value !== "team" && value !== "leadership") return;
  audience.value = value;
  error.value = undefined;
}

async function copy() {
  if (!canSend.value) return;
  error.value = undefined;
  try {
    await navigator.clipboard.writeText(text.value);
    notice.value = t("alerts.incidents.stakeholderUpdate.copied");
  } catch {
    error.value = t("alerts.incidents.stakeholderUpdate.copyFailed");
  }
}

async function sendUpdate() {
  if (!canSend.value) return;
  error.value = undefined;
  try {
    const result = await send.mutateAsync({ audience: audience.value, text: text.value });
    analytics.track("incident_stakeholder_update_sent");
    emit("sent", result.sent_at);
    open.value = false;
  } catch (failure) {
    const status = isAxiosError(failure) ? failure.response?.status : undefined;
    error.value =
      status === 422
        ? t("alerts.incidents.stakeholderUpdate.noChannel")
        : status === 502
          ? t("alerts.incidents.stakeholderUpdate.deliveryFailed")
          : t("alerts.incidents.stakeholderUpdate.sendFailed");
  }
}
</script>
