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
    class="mb-1.5 flex min-w-0 flex-col gap-0.5"
    :aria-label="header"
    data-test="assistant-composer-queue"
    :data-held="held ? '' : undefined"
  >
    <div class="flex min-h-6 min-w-0 items-center gap-2 px-2.5">
      <OText
        variant="meta"
        as="p"
        class="min-w-0 flex-1 truncate"
        data-test="assistant-composer-queue-header"
      >
        {{ label }}
      </OText>
      <OButton
        v-if="held && sendable"
        variant="ghost-primary"
        size="xs"
        data-test="assistant-composer-queue-send"
        @click="emit('send')"
      >
        {{ t("assistant.composer.queue.send", { count: items.length }) }}
      </OButton>
    </div>
    <ol class="rounded-surface border-border-default flex min-w-0 flex-col border py-0.5">
      <li
        v-for="(item, index) in items"
        :key="`${index}:${item.at}`"
        class="group/row hover:bg-surface-subtle focus-within:bg-surface-subtle flex min-h-7 min-w-0 items-center gap-1 ps-2.5 pe-1"
        data-test="assistant-composer-queue-item"
      >
        <span class="text-text-body min-w-0 flex-1 truncate text-sm" :title="item.text">{{
          item.text
        }}</span>
        <span :class="ROW_ACTIONS_CLASS">
          <AssistantIconButton
            v-if="canSendNow(item)"
            :label="t('assistant.composer.queue.sendNow')"
            :icon="assistantGlyph.send"
            data-test="assistant-composer-queue-send-now"
            @click="emit('send-now', index)"
          />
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
        </span>
      </li>
    </ol>
  </section>
</template>

<script lang="ts">
// A row's buttons stay out of sight until it is hovered or focused; touch has no hover, so they always show.
const ROW_ACTIONS_CLASS =
  "flex shrink-0 items-center opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 motion-reduce:transition-none max-md:opacity-100 pointer-coarse:opacity-100";
</script>

<script setup lang="ts">
import { computed } from "vue";

import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import { useI18nTyped } from "@/types/i18n";

import type { QueuedMessage } from "./useComposerQueue";

const props = withDefaults(
  defineProps<{
    items: QueuedMessage[];
    /** Nothing sends until the user says so; each item's `heldBy` says why. */
    held: boolean;
    /** No answer runs, so Send can go now. */
    sendable: boolean;
    /** Whether this row can go into the running answer now. */
    canSendNow?: (item: QueuedMessage) => boolean;
  }>(),
  { canSendNow: () => false },
);

const emit = defineEmits<{
  (e: "edit", index: number): void;
  (e: "remove", index: number): void;
  (e: "send"): void;
  (e: "send-now", index: number): void;
}>();

const { t } = useI18nTyped();

const header = computed(() => {
  if (!props.held) return t("assistant.composer.queue.waiting");
  const reason = props.items.find((item) => item.heldBy)?.heldBy;
  if (reason === "refused") return t("assistant.composer.queue.heldRefused");
  if (reason === "failed") return t("assistant.composer.queue.heldFailed");
  return t("assistant.composer.queue.held");
});

const label = computed(() =>
  props.held
    ? t("assistant.composer.queue.heldCount", { count: props.items.length })
    : t("assistant.composer.queue.count", { count: props.items.length }),
);
</script>
