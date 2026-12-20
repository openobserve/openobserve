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
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import type { McpClientView } from "@/types/mcpOAuth";
import { appTitle } from "@/utils/mcpOAuth";

const props = defineProps<{
  client: McpClientView;
  /** The consent card shows a large heading; table cells use the compact form. */
  compact?: boolean;
}>();

const { t } = useI18nTyped();

const title = computed(() => {
  const heading = appTitle(props.client);
  return "key" in heading ? t(heading.key) : raw(heading.text);
});
const local = computed(() => props.client.label !== "domain_verified");
</script>

<template>
  <div class="flex min-w-0 items-center gap-3" data-test="mcp-oauth-app">
    <span
      v-if="!compact"
      class="bg-surface-subtle text-text-secondary rounded-surface flex size-11 shrink-0 items-center justify-center"
    >
      <OIcon :name="local ? 'computer' : 'public'" size="md" />
    </span>
    <div class="flex min-w-0 flex-col">
      <OTruncatedText
        :lines="compact ? 1 : 2"
        :class="[
          compact ? 'text-sm font-medium' : 'text-lg font-semibold',
          local && !compact ? 'text-status-warning-text' : 'text-text-heading',
        ]"
        data-test="mcp-oauth-app-title"
      >
        {{ title }}
      </OTruncatedText>
      <OTruncatedText class="text-text-secondary text-sm" data-test="mcp-oauth-app-name">
        {{ t("mcpOAuth.app.callsItself", { name: client.name }) }}
      </OTruncatedText>
    </div>
  </div>
</template>
