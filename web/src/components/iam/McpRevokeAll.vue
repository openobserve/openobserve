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

<script setup lang="ts">
import { ref } from "vue";
import { useMutation } from "@tanstack/vue-query";
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import { revokeAllGrantsMutation } from "@/services/mcp_oauth.queries";
import { useI18nTyped } from "@/types/i18n";

const props = defineProps<{ org: string; orgName: string }>();

const emit = defineEmits<{ failed: []; done: [] }>();

const { t } = useI18nTyped();
const open = ref(false);
const revokeAll = useMutation(() => revokeAllGrantsMutation(props.org));

const confirm = async (): Promise<void> => {
  try {
    await revokeAll.mutateAsync();
    emit("done");
  } catch {
    emit("failed");
  }
};
</script>

<template>
  <OButton
    variant="outline-destructive"
    size="sm-action"
    :loading="revokeAll.isPending.value"
    data-test="mcp-oauth-revoke-all"
    @click="open = true"
  >
    {{ t("mcpOAuth.revokeAll") }}
  </OButton>
  <ConfirmDialog
    v-model="open"
    :title="t('mcpOAuth.revokeAll')"
    :message="t('mcpOAuth.revokeAllConfirm', { org: orgName })"
    :ok-label="t('mcpOAuth.revokeAllOk')"
    ok-variant="destructive"
    focus-cancel
    @update:ok="confirm"
  />
</template>
