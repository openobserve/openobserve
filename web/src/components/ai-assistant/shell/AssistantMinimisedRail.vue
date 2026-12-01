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
  <!-- The strip lives in the frame under the page card, so it never covers page content -->
  <Teleport v-if="pills.length" :to="MAIN_SELECTOR">
    <nav
      ref="root"
      :aria-label="t('assistant.tray.label')"
      class="flex h-7 min-w-0 shrink-0 items-end justify-end gap-2 ps-2 max-md:pe-2"
      data-test="assistant-minimised-rail"
    >
      <ul
        v-if="!isMobile"
        ref="row"
        class="flex h-6 min-w-0 flex-1 flex-wrap justify-end gap-2 overflow-hidden"
      >
        <li
          v-for="(item, index) in newestFirst"
          :key="item.sid"
          :class="[
            'group bg-surface-base flex h-6 max-w-60 min-w-0 items-center rounded-full border ps-1 pe-0.5',
            item.signal === 'approval'
              ? 'border-assistant-signal-attention'
              : 'border-ai-accent/40',
            index >= fitCount ? 'invisible' : '',
          ]"
          :data-sid="item.sid"
          :data-signal="item.signal"
          data-test="assistant-tray-chip"
        >
          <OButton
            variant="ghost"
            size="xs"
            :aria-label="nameOf(item)"
            class="hover:text-text-heading h-5.5! min-w-0 flex-1 justify-start! gap-1.5 rounded-full! ps-1! pe-1! font-normal"
            data-test="assistant-tray-chip-restore"
            @click="emit('restore', item.sid)"
          >
            <AssistantStatusDot
              v-if="DOT[item.signal]"
              :state="DOT[item.signal]!"
              placement="inline"
            />
            <AssistantSpark v-else :size="16" />
            <OTruncatedText class="text-text-heading min-w-0 text-xs">{{
              item.title
            }}</OTruncatedText>
          </OButton>
          <!-- Close shows on hover or focus; touch has no hover, so it always shows there -->
          <OButton
            variant="ghost"
            size="icon-chip"
            :aria-label="t('assistant.tray.close', { title: raw(item.title) })"
            class="size-5! shrink-0 rounded-full! opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
            data-test="assistant-tray-chip-close"
            @click="emit('close', item.sid)"
          >
            <OIcon :name="assistantGlyph.close" size="xs" />
          </OButton>
        </li>
      </ul>
      <ODropdown v-if="overflow.length" side="top" align="end">
        <template #trigger>
          <OButton
            variant="ghost"
            size="xs"
            class="bg-surface-base! h-6! shrink-0 gap-1.5 rounded-full! border font-normal tabular-nums"
            data-test="assistant-tray-more"
          >
            <AssistantSpark v-if="isMobile" :size="16" />
            {{
              isMobile
                ? t("assistant.tray.toggle", { count: pills.length }, pills.length)
                : raw(`+${overflow.length}`)
            }}
          </OButton>
        </template>
        <ODropdownItem
          v-for="item in overflow"
          :key="item.sid"
          :aria-label="nameOf(item)"
          :data-test="`assistant-tray-more-${item.sid}`"
          @select="emit('restore', item.sid)"
        >
          <span class="flex min-w-0 flex-1 items-center gap-2">
            <AssistantStatusDot
              v-if="DOT[item.signal]"
              :state="DOT[item.signal]!"
              placement="inline"
            />
            <OTruncatedText class="min-w-0 flex-1">{{ item.title }}</OTruncatedText>
          </span>
        </ODropdownItem>
      </ODropdown>
    </nav>
  </Teleport>
</template>

<script lang="ts">
import type { AssistantSignal } from "@/components/ai-assistant/common/assistantUi";
import type { Sid } from "@/composables/assistant";
import type { I18nKey } from "@/types/i18n";

import type { ThreadPill } from "./threadsBar";

export interface AssistantMinimisedRailProps {
  /** Minimised windows, oldest first. */
  order: Sid[];
}

const MAIN_SELECTOR = "main[data-test='main-content']";

const DOT: Record<ThreadPill["signal"], AssistantSignal | null> = {
  running: "working",
  approval: "attention",
  failed: "failed",
  unread: "unread",
  idle: null,
};

const STATE_WORD: Partial<Record<ThreadPill["signal"], I18nKey>> = {
  running: "assistant.history.state.answering",
  approval: "assistant.history.state.needsYou",
  failed: "assistant.history.state.failed",
};
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";

import AssistantSpark from "@/components/ai-assistant/common/AssistantSpark.vue";
import AssistantStatusDot from "@/components/ai-assistant/common/AssistantStatusDot.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { useAssistantStore } from "@/composables/assistant";
import useBreakpoint from "@/composables/useBreakpoint";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";

import { minimisedPill } from "./threadsBar";

const props = defineProps<AssistantMinimisedRailProps>();

const emit = defineEmits<{ restore: [sid: Sid]; close: [sid: Sid] }>();

const { t } = useI18nTyped();
const store = useAssistantStore();
const { isMobile } = useBreakpoint();
const root = ref<HTMLElement | null>(null);
const row = ref<HTMLElement | null>(null);
const fitCount = ref(Number.POSITIVE_INFINITY);
let sizes: ResizeObserver | null = null;

const pills = computed(() =>
  props.order.map((sid) =>
    minimisedPill(sid, store.state.sessions[sid], String(t("assistant.thread.newChatTitle"))),
  ),
);
// The newest chats keep a chip; the oldest are first to move behind the count.
const newestFirst = computed(() => [...pills.value].reverse());
const overflow = computed(() =>
  isMobile.value ? newestFirst.value : newestFirst.value.slice(fitCount.value),
);

// Chips that wrap past the strip's one line are hidden there and listed behind "+N" instead.
function measure(): void {
  const items = [...(row.value?.children ?? [])] as HTMLElement[];
  const top = items[0]?.offsetTop ?? 0;
  const wrapped = items.findIndex((item) => item.offsetTop > top);
  fitCount.value = wrapped < 0 ? Number.POSITIVE_INFINITY : wrapped;
}

watch(
  row,
  (el) => {
    sizes?.disconnect();
    sizes = null;
    if (!el || typeof ResizeObserver === "undefined") return;
    sizes = new ResizeObserver(measure);
    sizes.observe(el);
  },
  { flush: "post" },
);

watch(
  () => props.order.join(),
  () => void nextTick(measure),
  { flush: "post" },
);

onBeforeUnmount(() => sizes?.disconnect());

function nameOf(item: ThreadPill): I18nText {
  const word = STATE_WORD[item.signal];
  return raw(word ? `${item.title}, ${String(t(word))}` : item.title);
}

defineExpose({ el: root });
</script>
