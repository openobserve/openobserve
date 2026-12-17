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

<!-- One fix of a new alert, waiting for the alert's save: its name opens and closes its fields. -->
<template>
  <div class="flex min-w-0 items-center gap-2 py-1 text-sm" data-test="alert-autoresolve-draft-row">
    <OButton
      variant="ghost"
      size="sm"
      :icon-left="open ? 'expand-more' : 'chevron-right'"
      class="-ms-2 min-w-0"
      :disabled="disabled"
      :aria-expanded="open"
      data-test="alert-autoresolve-draft-toggle"
      @click="emit('toggle')"
    >
      <OTruncatedText>{{ name }}</OTruncatedText>
    </OButton>
    <span class="flex min-w-0 flex-wrap items-center gap-1">
      <OTag v-for="mcp in mcps" :key="mcp" variant="default-soft" size="sm" :label="raw(mcp)" />
    </span>
    <OButton
      icon-only
      icon-left="delete"
      variant="ghost"
      size="icon"
      class="ms-auto shrink-0"
      :disabled="disabled"
      :aria-label="t('alerts.autoresolve.add.removeName', { name })"
      data-test="alert-autoresolve-draft-remove"
      @click="emit('remove')"
    >
      <OTooltip :content="t('common.remove')" side="top" />
    </OButton>
  </div>
</template>

<script setup lang="ts">
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";

defineProps<{
  name: I18nText;
  mcps: string[];
  open: boolean;
  disabled?: boolean;
}>();

const emit = defineEmits<{ toggle: []; remove: [] }>();

const { t } = useI18nTyped();
</script>
