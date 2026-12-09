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
  <template v-if="chatActions">
    <div class="flex min-w-0 flex-col gap-1 px-3 py-1.5" data-test="assistant-title-menu-header">
      <OText as="span" variant="meta">{{ t("assistant.thread.thisChat") }}</OText>
      <OTag
        v-if="saveTagShown && saveTag"
        type="assistantSave"
        :value="saveTag"
        size="xs"
        class="self-start"
      />
    </div>
    <ODropdownItem
      :icon-left="assistantGlyph.codingAgent"
      :disabled="running"
      :description="running ? t('assistant.thread.copyForAgentBusy') : null"
      data-test="assistant-thread-menu-copy-for-agent"
      @select="emit('copyForAgent')"
    >
      {{ t("assistant.thread.copyForAgent") }}
    </ODropdownItem>
    <template v-for="action in actions" :key="action.id">
      <slot v-if="action.id === 'share'" name="menu-share" />
      <ODropdownSub
        v-else-if="action.id === 'download'"
        :text-value="action.label"
        data-test="assistant-thread-menu-download"
      >
        <template #icon-left><OIcon :name="action.icon" size="sm" /></template>
        <template #trigger>{{ action.label }}</template>
        <ODropdownItem
          v-for="format in DOWNLOAD_FORMATS"
          :key="format"
          :data-test="`assistant-thread-menu-download-${format}`"
          @select="emit('download', format)"
        >
          {{ downloadFormatLabel(format, t) }}
        </ODropdownItem>
      </ODropdownSub>
      <ODropdownItem
        v-else-if="action.id !== 'delete'"
        :icon-left="action.icon"
        :data-test="`assistant-thread-menu-${action.id}`"
        @select="emit('action', action.id)"
      >
        {{ action.label }}
      </ODropdownItem>
    </template>
  </template>
  <slot v-if="foldedLayout && layoutDirect" name="menu-layout" />
  <ODropdownSub v-else-if="foldedLayout" :text-value="t('assistant.shell.openAs')">
    <template #icon-left><OIcon :name="assistantGlyph.fullPage" size="sm" /></template>
    <template #trigger>
      <span data-test="assistant-title-menu-layout">{{ t("assistant.shell.openAs") }}</span>
    </template>
    <slot name="menu-layout" />
  </ODropdownSub>
  <ODropdownSeparator v-if="hasExtra && (chatActions || foldedLayout)" />
  <slot name="menu-extra" :after-close="afterClose" />
  <template v-if="deleteAction">
    <ODropdownSeparator />
    <ODropdownItem
      variant="destructive"
      :icon-left="deleteAction.icon"
      data-test="assistant-thread-menu-delete"
      @select="emit('remove')"
    >
      {{ deleteAction.label }}
    </ODropdownItem>
  </template>
</template>

<script setup lang="ts">
import { computed } from "vue";

import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import {
  DOWNLOAD_FORMATS,
  downloadFormatLabel,
  type ChatAction,
  type ChatActionId,
  type DownloadFormat,
} from "@/components/ai-assistant/history/chatActions";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import ODropdownSub from "@/lib/overlay/Dropdown/ODropdownSub.vue";
import { useI18nTyped } from "@/types/i18n";

const props = defineProps<{
  chatActions: boolean;
  actions: ChatAction[];
  running: boolean;
  saveTag: string | null;
  saveTagShown: boolean;
  foldedLayout: boolean;
  layoutDirect?: boolean;
  hasExtra: boolean;
  afterClose: (run: () => void) => void;
}>();

const emit = defineEmits<{
  copyForAgent: [];
  action: [id: ChatActionId];
  download: [format: DownloadFormat];
  remove: [];
}>();

defineSlots<{
  "menu-layout"?: () => unknown;
  "menu-share"?: () => unknown;
  "menu-extra"?: (props: { afterClose: (run: () => void) => void }) => unknown;
}>();

const { t } = useI18nTyped();
const deleteAction = computed(() => props.actions.find((action) => action.id === "delete"));
</script>
