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
import { computed, ref } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import ORadioGroup from "@/lib/forms/Radio/ORadioGroup.vue";
import McpOAuthAppIdentity from "./McpOAuthAppIdentity.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import type { McpConsentView } from "@/types/mcpOAuth";

const SEARCH_OVER = 8;

const props = defineProps<{
  view: McpConsentView;
  busy: "continue" | "cancel" | null;
}>();

const emit = defineEmits<{ choose: [org: string]; cancel: [org: string] }>();

const { t } = useI18nTyped();

const orgs = computed(() => props.view.orgs ?? []);
const chosen = ref<string>(orgs.value[0]?.id ?? "");
const search = ref("");
const shown = computed(() => {
  const needle = search.value.trim().toLowerCase();
  if (!needle) return orgs.value;
  return orgs.value.filter(
    (org) => org.name.toLowerCase().includes(needle) || org.id.toLowerCase().includes(needle),
  );
});
// Continue acts only on a choice the list still shows; clearing the search brings it back.
const picked = computed(() =>
  shown.value.some((org) => org.id === chosen.value) ? chosen.value : "",
);
</script>

<template>
  <div class="flex flex-col gap-4" data-test="mcp-oauth-picker">
    <McpOAuthAppIdentity :client="view.client" />
    <div class="flex flex-col gap-1">
      <p class="text-text-heading text-base font-semibold">
        {{ t("mcpOAuth.consent.pickOrgTitle") }}
      </p>
      <p class="text-text-secondary text-sm">
        {{ t("mcpOAuth.consent.signedInAs", { email: view.account.email }) }}
      </p>
    </div>
    <OInput
      v-if="orgs.length > SEARCH_OVER"
      v-model="search"
      :placeholder="t('mcpOAuth.consent.orgSearch')"
      clearable
      data-test="mcp-oauth-org-search"
    >
      <template #icon-left>
        <OIcon name="search" size="sm" />
      </template>
    </OInput>
    <!-- A fixed-height list scrolls inside the card, so filtering never moves the buttons. -->
    <div
      class="border-border-subtle rounded-default overflow-y-auto border p-2"
      :class="orgs.length > SEARCH_OVER ? 'h-72' : ''"
    >
      <ORadioGroup
        v-if="shown.length"
        v-model="chosen"
        orientation="vertical"
        :label="t('mcpOAuth.consent.pickOrgTitle')"
      >
        <ORadio
          v-for="org in shown"
          :key="org.id"
          :value="org.id"
          :label="raw(org.name)"
          :data-test="`mcp-oauth-org-${org.id}`"
        />
      </ORadioGroup>
      <p v-else class="text-text-secondary p-2 text-sm" data-test="mcp-oauth-org-none">
        {{ t("mcpOAuth.consent.noOrgMatch") }}
      </p>
    </div>
    <div class="grid grid-cols-2 gap-2">
      <OButton
        variant="outline"
        size="sm-action"
        block
        :loading="busy === 'cancel'"
        :disabled="!!busy || !chosen"
        data-test="mcp-oauth-cancel"
        @click="emit('cancel', chosen)"
      >
        {{ t("common.cancel") }}
      </OButton>
      <OButton
        variant="primary"
        size="sm-action"
        block
        :loading="busy === 'continue'"
        :disabled="!!busy || !picked"
        data-test="mcp-oauth-org-continue"
        @click="emit('choose', picked)"
      >
        {{ t("mcpOAuth.consent.continue") }}
      </OButton>
    </div>
  </div>
</template>
