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
import { computed } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import McpOAuthAppIdentity from "./McpOAuthAppIdentity.vue";
import McpOAuthSwitchAccount from "./McpOAuthSwitchAccount.vue";
import { useI18nTyped } from "@/types/i18n";
import type { McpConsentView } from "@/types/mcpOAuth";

const props = defineProps<{
  view: McpConsentView;
  busy: "allow" | "cancel" | "switch" | null;
}>();

const emit = defineEmits<{
  decide: [decision: "allow" | "cancel"];
  switchAccount: [];
  changeAccess: [];
}>();

const { t } = useI18nTyped();

const accessText = computed(() => {
  if (props.view.role_read_only) return t("mcpOAuth.consent.accessRoleReadOnly");
  return props.view.access === "read"
    ? t("mcpOAuth.consent.accessReadLabel")
    : t("mcpOAuth.consent.accessRoleLabel");
});
</script>

<template>
  <div class="flex flex-col gap-4" data-test="mcp-oauth-continue">
    <McpOAuthAppIdentity :client="view.client" />
    <i18n-t
      keypath="mcpOAuth.consent.wantsToConnect"
      tag="p"
      scope="global"
      class="text-text-body text-base"
    >
      <template #org>
        <b data-test="mcp-oauth-org">{{ view.org?.name }}</b>
      </template>
    </i18n-t>
    <div class="flex items-center gap-2">
      <p class="text-text-secondary text-sm" data-test="mcp-oauth-access">
        {{ t("mcpOAuth.consent.accessLabel") }}:
        <span class="text-text-body font-medium">{{ accessText }}</span>
      </p>
      <OButton
        v-if="!view.role_read_only"
        variant="link"
        :disabled="!!busy"
        data-test="mcp-oauth-access-change"
        @click="emit('changeAccess')"
      >
        {{ t("mcpOAuth.continue.changeAccess") }}
      </OButton>
    </div>
    <OBanner
      v-if="view.warning === 'hosted_redirect'"
      variant="default"
      icon="info"
      dense
      :content="t('mcpOAuth.consent.redirectHosted', { client: view.client.name })"
      data-test="mcp-oauth-hosted-warning"
    />
    <OButton
      variant="primary"
      size="sm-action"
      block
      :loading="busy === 'allow'"
      :disabled="!!busy"
      data-test="mcp-oauth-continue-as"
      @click="emit('decide', 'allow')"
    >
      {{ t("mcpOAuth.continue.as", { email: view.account.email }) }}
    </OButton>
    <div class="flex items-center justify-between gap-2">
      <McpOAuthSwitchAccount :busy="busy" @switch-account="emit('switchAccount')" />
      <OButton
        variant="outline"
        size="sm-action"
        :loading="busy === 'cancel'"
        :disabled="!!busy"
        data-test="mcp-oauth-cancel"
        @click="emit('decide', 'cancel')"
      >
        {{ t("common.cancel") }}
      </OButton>
    </div>
  </div>
</template>
