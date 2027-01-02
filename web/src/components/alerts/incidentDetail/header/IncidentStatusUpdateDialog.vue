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
  <ODialog
    v-model:open="open"
    size="md"
    :title="t('alerts.incidents.v8.header.updateTitle')"
    :primary-button-label="t('alerts.incidents.v8.header.postAndCopy')"
    :primary-button-disabled="!message.trim()"
    :primary-button-loading="post.isPending.value"
    :secondary-button-label="t('common.cancel')"
    data-test="incident-status-update-dialog"
    @click:primary="submit"
    @click:secondary="open = false"
  >
    <div class="flex flex-col gap-4">
      <OTextarea
        v-model="message"
        :label="t('common.update')"
        :help-text="t('alerts.incidents.v8.header.updateHelp')"
        :rows="8"
        data-test="incident-status-update-message"
      />
      <OSelect
        v-model="nextUpdate"
        :label="t('alerts.incidents.v8.header.nextUpdate')"
        :options="nextUpdateOptions"
        :help-text="t('alerts.incidents.v8.header.nextUpdateNote')"
        data-test="incident-status-update-next"
      />
      <p class="text-text-secondary m-0 text-xs">
        {{ t("alerts.incidents.v8.header.updateNote") }}
      </p>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useMutation } from "@tanstack/vue-query";
import { serverNowMs } from "@/composables/useAnnouncementBanners";
import { toast } from "@/lib/feedback/Toast/useToast";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import type { IncidentWithAlerts } from "@/services/incidents";
import { postIncidentStatusUpdateMutation } from "@/services/incidents.queries";
import { raw, useI18nTyped } from "@/types/i18n";
import { copyToClipboard } from "@/utils/clipboard";
import { incidentTime } from "@/utils/incidents/incidentUnfold";
import { apiErrorMessage } from "@/utils/oncall";
import { statusUpdateDraft } from "./statusUpdateDraft";

const MINUTE_US = 60_000_000;

const props = defineProps<{
  orgId: string;
  incident: IncidentWithAlerts;
  zone: string;
  link: string;
}>();
const open = defineModel<boolean>("open", { required: true });
const emit = defineEmits<{ posted: [] }>();

const { t } = useI18nTyped();
const post = useMutation(() => postIncidentStatusUpdateMutation(props.orgId));

const message = ref("");
/** Minutes until the next update; 0 gives no time. */
const nextUpdate = ref(0);
const nextUpdateOptions = computed(() => [
  { label: t("alerts.incidents.v8.header.nextUpdateNone"), value: 0 },
  { label: t("alerts.incidents.v8.header.nextUpdate30"), value: 30 },
  { label: t("alerts.incidents.v8.header.nextUpdate60"), value: 60 },
]);

// Filled only on opening, so a background refresh never replaces what someone typed.
watch(
  open,
  (isOpen) => {
    if (!isOpen) return;
    message.value = statusUpdateDraft(t, props);
    nextUpdate.value = 0;
  },
  { immediate: true },
);

const submit = async () => {
  const text = message.value.trim();
  if (!text || post.isPending.value) return;
  const nextAt = nextUpdate.value
    ? Math.round(serverNowMs() * 1000) + nextUpdate.value * MINUTE_US
    : undefined;
  try {
    await post.mutateAsync({
      id: props.incident.id,
      update: { message: text, ...(nextAt !== undefined && { next_update_at: nextAt }) },
    });
  } catch (error) {
    console.error("Failed to post the status update:", error);
    toast({
      variant: "error",
      message: raw(apiErrorMessage(error)) || t("alerts.incidents.v8.header.updateFailed"),
    });
    return;
  }
  // The copy leaves the page, so it says the time itself.
  const next =
    nextAt === undefined
      ? ""
      : `\n${t("alerts.incidents.v8.header.draftNextUpdate", {
          time: incidentTime(props.zone, nextAt),
          zone: props.zone,
        })}`;
  const copied = await copyToClipboard(text + next, t, { silent: true });
  toast({
    variant: copied ? "success" : "warning",
    message: copied
      ? t("alerts.incidents.v8.header.updatePosted")
      : t("alerts.incidents.v8.header.updatePostedNotCopied"),
  });
  open.value = false;
  emit("posted");
};
</script>
