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
  <!-- Only the chip takes the pointer at rest, so the hidden panel never blocks the page under it -->
  <nav
    :aria-label="t('assistant.tray.label')"
    :data-open="open ? '' : undefined"
    class="group/edge pointer-events-none fixed end-0 bottom-18 z-5000 flex flex-col-reverse items-end"
    data-test="assistant-minimised-edge"
    @keydown.esc="open = false"
  >
    <OButton
      variant="ghost"
      size="xs"
      :aria-label="t('assistant.tray.toggle', { count: pills.length }, pills.length)"
      :aria-expanded="open ? 'true' : 'false'"
      class="bg-surface-base! border-ai-accent/40 shadow-ai-accent/20 pointer-events-auto relative h-7! translate-x-1 gap-1.5 rounded-s-full! rounded-e-none! border border-e-0 ps-2.5! pe-3! font-normal shadow-sm transition-transform group-focus-within/edge:translate-x-0 group-hover/edge:translate-x-0 group-data-[open]/edge:translate-x-0! motion-reduce:transition-none"
      data-test="assistant-minimised-focus"
      @click="open = !open"
    >
      <AssistantSpark :size="16" :working="urgent === 'running'" />
      <span class="text-text-secondary text-xs font-medium tabular-nums">{{ pills.length }}</span>
      <AssistantStatusDot
        v-if="urgent && MINIMISED_DOT[urgent]"
        :state="MINIMISED_DOT[urgent]!"
        placement="corner"
        class="pointer-events-none"
      />
    </OButton>
    <div
      class="translate-y-1 pe-2 pb-2 opacity-0 transition group-focus-within/edge:pointer-events-auto group-focus-within/edge:translate-y-0 group-focus-within/edge:opacity-100 group-hover/edge:pointer-events-auto group-hover/edge:translate-y-0 group-hover/edge:opacity-100 group-data-[open]/edge:pointer-events-auto group-data-[open]/edge:translate-y-0 group-data-[open]/edge:opacity-100 motion-reduce:transition-none"
    >
      <div
        class="bg-surface-base border-border-default rounded-surface flex w-80 max-w-[calc(100vw-1rem)] flex-col gap-1 border p-2 shadow-lg"
        data-test="assistant-minimised-panel"
      >
        <OText as="span" variant="meta" class="px-1.5">{{ t("assistant.tray.label") }}</OText>
        <ul class="flex max-h-[50vh] flex-col overflow-y-auto">
          <li
            v-for="item in pills"
            :key="item.sid"
            class="group/row flex min-w-0 items-start gap-1"
            :data-sid="item.sid"
            :data-signal="item.signal"
            data-test="assistant-tray-chip"
          >
            <OButton
              variant="ghost"
              size="sm"
              block
              :aria-label="minimisedName(item, t)"
              class="h-auto! min-w-0 flex-1 items-start! justify-start! gap-2 px-1.5! py-1.5! font-normal"
              data-test="assistant-tray-chip-restore"
              @click="restore(item.sid)"
            >
              <AssistantStatusDot
                v-if="MINIMISED_DOT[item.signal]"
                :state="MINIMISED_DOT[item.signal]!"
                placement="inline"
                class="mt-1.5 shrink-0"
              />
              <AssistantSpark v-else :size="16" class="mt-0.5" />
              <OTruncatedText :lines="2" class="text-text-heading min-w-0 text-start text-sm">{{
                item.title
              }}</OTruncatedText>
            </OButton>
            <AssistantIconButton
              :label="t('assistant.tray.close', { title: raw(item.title) })"
              :icon="assistantGlyph.close"
              no-tooltip
              class="mt-0.5 shrink-0 opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100"
              data-test="assistant-tray-chip-close"
              @click="emit('close', item.sid)"
            />
          </li>
        </ul>
        <OButton
          variant="ghost-primary"
          size="chip"
          class="self-start"
          data-test="assistant-minimised-switch"
          @click="emit('switch')"
        >
          {{ t("assistant.tray.switchToBubbles") }}
        </OButton>
      </div>
    </div>
  </nav>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";

import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import AssistantSpark from "@/components/ai-assistant/common/AssistantSpark.vue";
import AssistantStatusDot from "@/components/ai-assistant/common/AssistantStatusDot.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import type { Sid } from "@/composables/assistant";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { raw, useI18nTyped } from "@/types/i18n";

import { MINIMISED_DOT, minimisedName, urgentOf } from "./minimisedChats";
import type { ThreadPill } from "./threadsBar";

const props = defineProps<{ pills: ThreadPill[] }>();

const emit = defineEmits<{ restore: [sid: Sid]; close: [sid: Sid]; switch: [] }>();

const { t } = useI18nTyped();
// A tap pins the panel open, since touch has no hover to reveal it.
const open = ref(false);

const urgent = computed(() => urgentOf(props.pills));

watch(
  () => props.pills.length,
  (count) => {
    if (!count) open.value = false;
  },
);

function restore(sid: Sid): void {
  open.value = false;
  emit("restore", sid);
}
</script>
