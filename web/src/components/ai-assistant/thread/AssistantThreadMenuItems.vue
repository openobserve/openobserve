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
    <slot name="menu-share" />
    <ODropdownItem
      :icon-left="pinned ? assistantGlyph.unpin : assistantGlyph.pin"
      data-test="assistant-thread-menu-pin"
      @select="emit('pin')"
    >
      {{ pinned ? t("assistant.thread.unpin") : t("assistant.thread.pin") }}
    </ODropdownItem>
    <ODropdownSub :text-value="t('assistant.thread.download')">
      <template #icon-left><OIcon :name="assistantGlyph.download" size="sm" /></template>
      <template #trigger>{{ t("assistant.thread.download") }}</template>
      <ODropdownItem
        data-test="assistant-thread-menu-download-markdown"
        @select="emit('download', 'markdown')"
      >
        {{ t("assistant.thread.downloadMarkdown") }}
      </ODropdownItem>
      <ODropdownItem
        data-test="assistant-thread-menu-download-json"
        @select="emit('download', 'json')"
      >
        {{ t("assistant.thread.downloadJson") }}
      </ODropdownItem>
    </ODropdownSub>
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
  <template v-if="chatActions">
    <ODropdownSeparator />
    <ODropdownItem
      variant="destructive"
      :icon-left="assistantGlyph.remove"
      data-test="assistant-thread-menu-delete"
      @select="emit('remove')"
    >
      {{ t("assistant.thread.delete") }}
    </ODropdownItem>
  </template>
</template>

<script setup lang="ts">
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import ODropdownSub from "@/lib/overlay/Dropdown/ODropdownSub.vue";
import { useI18nTyped } from "@/types/i18n";

defineProps<{
  chatActions: boolean;
  running: boolean;
  pinned: boolean;
  saveTag: string | null;
  saveTagShown: boolean;
  foldedLayout: boolean;
  layoutDirect?: boolean;
  hasExtra: boolean;
  afterClose: (run: () => void) => void;
}>();

const emit = defineEmits<{
  copyForAgent: [];
  pin: [];
  download: [format: "markdown" | "json"];
  remove: [];
}>();

defineSlots<{
  "menu-layout"?: () => unknown;
  "menu-share"?: () => unknown;
  "menu-extra"?: (props: { afterClose: (run: () => void) => void }) => unknown;
}>();

const { t } = useI18nTyped();
</script>
