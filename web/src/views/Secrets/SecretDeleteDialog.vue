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
    :title="
      usedBy
        ? t('secrets.delete.inUseTitle', { name: raw(secret?.name) })
        : t('secrets.delete.title', { name: raw(secret?.name) })
    "
    :primary-button-label="usedBy ? undefined : t('common.delete')"
    primary-button-variant="destructive"
    primary-button-data-test="secret-delete-confirm"
    :primary-button-loading="remove.isPending.value"
    :secondary-button-label="usedBy ? t('common.close') : t('common.cancel')"
    :secondary-button-data-test="usedBy ? 'secret-delete-close' : 'secret-delete-cancel'"
    secondary-button-variant="outline"
    initial-focus="secondary"
    data-test="secret-delete-dialog"
    @update:open="(v: boolean) => emit('update:open', v)"
    @click:secondary="emit('update:open', false)"
    @click:primary="confirm"
  >
    <div class="flex flex-col gap-3">
      <OBanner v-if="refusal" variant="error-soft" icon="error" data-test="secret-delete-error">
        <strong>{{ refusal.lead }}</strong>
        <template v-if="refusal.detail">{{ " " }}{{ refusal.detail }}</template>
      </OBanner>
      <template v-if="usedBy">
        <p class="text-text-body text-sm">{{ t("secrets.delete.inUseMessage") }}</p>
        <ul
          v-if="usedBy.names.length"
          class="border-border-default bg-surface-subtle rounded-default flex flex-col gap-1 border px-3 py-2 font-mono text-sm"
          data-test="secret-delete-used-by"
        >
          <li v-for="name in usedBy.names" :key="name">{{ name }}</li>
        </ul>
        <p
          v-if="usedBy.others"
          class="text-text-secondary text-xs"
          data-test="secret-delete-used-by-others"
        >
          {{ t("secrets.delete.inUseOthers", { count: usedBy.others }, usedBy.others) }}
        </p>
      </template>
      <p v-else-if="!refusal" class="text-text-body text-sm">{{ t("secrets.delete.message") }}</p>
      <p
        v-if="!usedBy && !refusal && isMetaOrg"
        class="text-text-secondary text-xs"
        data-test="secret-delete-platform-note"
      >
        {{ t("secrets.platform.deleteNote") }}
      </p>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { useMutation } from "@tanstack/vue-query";

import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import useIsMetaOrg from "@/composables/useIsMetaOrg";
import type { SecretItem, SecretUsedBy } from "@/services/secrets";
import { deleteSecretMutation } from "@/services/secrets.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { storeFailure, usedByCount } from "./secretStore";

const props = defineProps<{
  open: boolean;
  secret: SecretItem | null;
}>();

const emit = defineEmits<{
  (_e: "update:open", _value: boolean): void;
}>();

const { t } = useI18nTyped();
const { isMetaOrg } = useIsMetaOrg();
const orgId = useOrgId();
const remove = useMutation(() => deleteSecretMutation(orgId.value));

// A secret the list already shows as used goes straight to who uses it; the server re-checks on delete.
const usedBy = ref<SecretUsedBy | null>(
  props.secret && usedByCount(props.secret) > 0 ? props.secret.used_by : null,
);
const refusal = ref<{ lead: I18nText; detail?: I18nText } | null>(null);

async function confirm() {
  if (!props.secret) return;
  refusal.value = null;
  try {
    await remove.mutateAsync(props.secret.id);
    emit("update:open", false);
  } catch (err) {
    const f = storeFailure(err);
    if (f.code === "secret_in_use") {
      usedBy.value = f.usedBy ?? { names: [], others: 0 };
    } else if (f.code === "secret_not_found") {
      refusal.value = { lead: t("secrets.errors.notFound") };
    } else if (f.status === 403) {
      refusal.value = {
        lead: t("secrets.errors.deleteForbiddenLead"),
        detail: t("secrets.errors.forbiddenDetail"),
      };
    } else {
      refusal.value = { lead: t("secrets.errors.deleteFailed") };
    }
  }
}

defineExpose({ confirm, usedBy });
</script>
