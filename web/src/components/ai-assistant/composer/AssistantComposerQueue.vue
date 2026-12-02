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
  <section
    class="border-border-default bg-surface-base rounded-t-surface mx-2.5 flex min-w-0 flex-col gap-0.5 border border-b-0 px-3 pt-1.5 pb-2"
    :aria-label="header"
    data-test="assistant-composer-queue"
    :data-held="held ? '' : undefined"
  >
    <div class="flex min-h-6 min-w-0 items-center gap-2">
      <OIcon
        :name="assistantGlyph.queueList"
        size="xs"
        class="text-text-secondary shrink-0"
        aria-hidden="true"
      />
      <OText
        variant="meta"
        as="p"
        class="min-w-0 flex-1 truncate"
        data-test="assistant-composer-queue-header"
      >
        {{ header }}
      </OText>
      <OButton
        v-if="held && sendable"
        variant="primary"
        size="xs"
        data-test="assistant-composer-queue-send"
        @click="emit('send')"
      >
        {{ t("assistant.composer.queue.send", { count: items.length }) }}
      </OButton>
    </div>
    <ol class="flex min-w-0 flex-col">
      <li
        v-for="(item, index) in items"
        :key="`${index}:${item.at}`"
        class="flex min-h-6 min-w-0 items-center gap-2"
        data-test="assistant-composer-queue-item"
      >
        <span class="text-text-secondary w-3 shrink-0 text-end text-xs tabular-nums">{{
          index + 1
        }}</span>
        <span class="text-text-body min-w-0 flex-1 truncate text-sm" :title="item.text">{{
          item.text
        }}</span>
        <AssistantIconButton
          :label="t('assistant.composer.queue.editItem', { n: index + 1 })"
          :icon="assistantGlyph.edit"
          data-test="assistant-composer-queue-edit"
          @click="emit('edit', index)"
        />
        <AssistantIconButton
          :label="t('assistant.composer.queue.removeItem', { n: index + 1 })"
          :icon="assistantGlyph.close"
          data-test="assistant-composer-queue-remove"
          @click="emit('remove', index)"
        />
      </li>
    </ol>
  </section>
</template>

<script setup lang="ts">
import { computed } from "vue";

import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import { useI18nTyped } from "@/types/i18n";

import type { QueuedMessage } from "./useComposerQueue";

const props = defineProps<{
  items: QueuedMessage[];
  /** The answer stopped or the page reloaded: nothing sends until the user says so. */
  held: boolean;
  /** No answer runs, so Send can go now. */
  sendable: boolean;
}>();

const emit = defineEmits<{
  (e: "edit", index: number): void;
  (e: "remove", index: number): void;
  (e: "send"): void;
}>();

const { t } = useI18nTyped();

const header = computed(() =>
  props.held ? t("assistant.composer.queue.held") : t("assistant.composer.queue.waiting"),
);
</script>
