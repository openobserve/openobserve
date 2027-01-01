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
    size="sm"
    :title="t('alerts.incidents.v8.activity.commentTitle')"
    :primary-button-label="t('alerts.incidents.v8.activity.postComment')"
    :primary-button-disabled="!draft.trim()"
    :primary-button-loading="posting"
    :secondary-button-label="t('common.cancel')"
    data-test="incident-comment-dialog"
    @click:primary="submit"
    @click:secondary="open = false"
  >
    <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- only catches the send shortcut bubbling from the text field inside -->
    <div class="flex flex-col gap-1.5" @keydown.enter="onEnter">
      <OTextarea
        ref="field"
        v-model="draft"
        autofocus
        :label="t('alerts.incidents.v8.activity.comment')"
        :help-text="t('alerts.incidents.v8.activity.commentHelp')"
        :rows="5"
        data-test="incident-comment-text"
      />
      <span class="text-text-secondary text-xs">{{
        t("alerts.incidents.v8.activity.commentShortcut", { keys: shortcut })
      }}</span>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { ref, watch } from "vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import incidentsService from "@/services/incidents";
import { raw, useI18nTyped } from "@/types/i18n";
import { isMacOS } from "@/utils/keyboardShortcuts";

const props = defineProps<{ orgId: string; incidentId: string }>();
const open = defineModel<boolean>("open", { required: true });
const emit = defineEmits<{ posted: [] }>();

const { t } = useI18nTyped();
const shortcut = raw(isMacOS() ? "⌘ Enter" : "Ctrl+Enter");

// Kept while the dialog is closed; cleared by a post, or by another incident.
const draft = ref("");
const posting = ref(false);
const field = ref<InstanceType<typeof OTextarea> | null>(null);
watch(
  () => props.incidentId,
  () => (draft.value = ""),
);

const submit = async () => {
  if (posting.value) return;
  const text = draft.value.trim();
  if (!text) {
    field.value?.focus();
    return;
  }
  const { orgId, incidentId } = props;
  posting.value = true;
  try {
    await incidentsService.postComment(orgId, incidentId, text);
  } catch (error) {
    console.error("Failed to post the comment:", error);
    toast({ variant: "error", message: t("toastMessages.alerts.failedToPostComment") });
    return;
  } finally {
    posting.value = false;
  }
  toast({ variant: "success", message: t("toastMessages.alerts.commentPostedSuccessfully") });
  if (incidentId !== props.incidentId) return;
  draft.value = "";
  open.value = false;
  emit("posted");
};

const onEnter = (event: KeyboardEvent) => {
  if (!event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  void submit();
};
</script>
