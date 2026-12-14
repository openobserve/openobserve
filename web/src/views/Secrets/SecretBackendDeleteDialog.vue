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
    :open="open"
    size="sm"
    :title="t('secrets.backends.delete.title', { name: raw(backend?.name) })"
    :primary-button-label="t('common.delete')"
    primary-button-variant="destructive"
    primary-button-data-test="backend-delete-confirm"
    :primary-button-loading="remove.isPending.value"
    :primary-button-disabled="inUse"
    :secondary-button-label="t('common.cancel')"
    secondary-button-data-test="backend-delete-cancel"
    secondary-button-variant="outline"
    initial-focus="secondary"
    data-test="backend-delete-dialog"
    @update:open="(v: boolean) => emit('update:open', v)"
    @click:secondary="emit('update:open', false)"
    @click:primary="confirm"
  >
    <OBanner v-if="refusal" variant="error-soft" icon="error" data-test="backend-delete-error">
      <strong>{{ refusal.lead }}</strong>
      <template v-if="refusal.detail">{{ " " }}{{ refusal.detail }}</template>
    </OBanner>
    <p v-else class="text-text-body text-sm">{{ t("secrets.backends.delete.message") }}</p>
  </ODialog>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { useMutation } from "@tanstack/vue-query";

import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import type { SecretBackend } from "@/services/secrets";
import { deleteBackendMutation } from "@/services/secrets.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { storeFailure } from "./secretStore";

const props = defineProps<{
  open: boolean;
  backend: SecretBackend | null;
}>();

const emit = defineEmits<{
  (_e: "update:open", _value: boolean): void;
}>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const remove = useMutation(() => deleteBackendMutation(orgId.value));

const inUse = ref(false);
const refusal = ref<{ lead: I18nText; detail?: I18nText } | null>(null);

async function confirm() {
  if (!props.backend || inUse.value) return;
  refusal.value = null;
  try {
    await remove.mutateAsync(props.backend.id);
    emit("update:open", false);
  } catch (err) {
    const f = storeFailure(err);
    if (f.code === "backend_in_use") {
      inUse.value = true;
      refusal.value = {
        lead: t("secrets.backends.delete.inUseLead"),
        detail: t("secrets.backends.delete.inUseDetail"),
      };
    } else if (f.code === "secret_not_found") {
      refusal.value = { lead: t("secrets.errors.notFound") };
    } else if (f.status === 403) {
      refusal.value = {
        lead: t("emptyState.noAccess.title"),
        detail: t("secrets.backends.forbiddenDesc"),
      };
    } else {
      refusal.value = { lead: t("secrets.errors.deleteFailed") };
    }
  }
}

defineExpose({ confirm });
</script>
