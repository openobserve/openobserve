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

<!-- Unblock one value a run blocked: allowlist it now, then plan the removal for approval. -->
<template>
  <ODialog
    :open="open"
    size="sm"
    :title="t('autoresolve.response.unblock.title', { value: raw(value) })"
    :secondary-button-label="t('common.cancel')"
    :primary-button-label="t('autoresolve.response.unblock.start')"
    :primary-button-loading="unblock.isPending.value"
    :primary-button-disabled="!reason.trim()"
    primary-button-data-test="autoresolve-unblock-start"
    :nested="nested"
    data-test="autoresolve-unblock-dialog"
    @update:open="(v) => emit('update:open', v)"
    @click:secondary="emit('update:open', false)"
    @click:primary="onStart"
  >
    <div class="flex flex-col gap-3">
      <p class="text-text-body m-0 text-sm wrap-anywhere">
        {{ t("autoresolve.response.unblock.body", { value: raw(value) }) }}
      </p>
      <OTextarea
        v-model="reason"
        :label="t('autoresolve.response.unblock.reason')"
        :maxlength="MAX_REASON_CHARS"
        :rows="3"
        autogrow
        required
        autofocus
        data-test="autoresolve-unblock-reason"
      />
      <OInlineNotice
        v-if="error"
        variant="error"
        wrap
        :text="error"
        data-test="autoresolve-unblock-error"
      />
      <OBanner v-else variant="info" icon="info-outline" dense>
        {{ t("autoresolve.response.unblock.undo") }}
      </OBanner>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { ref, watch } from "vue";
import { useMutation } from "@tanstack/vue-query";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import { autoresolveErrorMessage } from "@/services/autoresolve";
import { unblockAutoResolveRunMutation } from "@/services/autoresolve.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { MAX_REASON_CHARS } from "@/utils/autoresolve/responseText";

const props = withDefaults(
  defineProps<{
    open: boolean;
    orgId: string;
    /** The run that blocked the value. */
    runId: string;
    value: string;
    nested?: boolean;
  }>(),
  { nested: false },
);

const emit = defineEmits<{ "update:open": [value: boolean]; started: [runId: string] }>();

const { t } = useI18nTyped();
const reason = ref("");
const error = ref<I18nText | null>(null);
watch(
  () => props.open,
  (open) => {
    if (!open) return;
    reason.value = "";
    error.value = null;
  },
);

const unblock = useMutation(() => unblockAutoResolveRunMutation(props.orgId));
const onStart = () => {
  const text = reason.value.trim();
  if (!text) return;
  error.value = null;
  unblock.mutate(
    { id: props.runId, value: props.value, reason: text },
    {
      onSuccess: ({ run_id }) => {
        emit("update:open", false);
        emit("started", run_id);
      },
      onError: (err: unknown) => {
        error.value = raw(autoresolveErrorMessage(err)) || t("autoresolve.response.unblock.failed");
      },
    },
  );
};
</script>
