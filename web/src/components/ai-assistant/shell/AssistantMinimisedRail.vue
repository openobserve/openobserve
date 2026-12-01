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
  <!-- At rest only the tab peeks from the end edge; hover, focus or a tap slides the chats out above it -->
  <nav
    v-if="pills.length"
    ref="root"
    :aria-label="t('assistant.tray.label')"
    :data-open="open ? '' : undefined"
    class="group/rail pointer-events-none fixed end-0 bottom-[max(4.5rem,calc(var(--o-toast-lift,0rem)+0.5rem))] z-5100 flex flex-col-reverse items-end"
    data-test="assistant-minimised-rail"
    @keydown.esc="open = false"
  >
    <OButton
      variant="ghost"
      size="sm"
      :aria-label="t('assistant.tray.toggle', { count: pills.length }, pills.length)"
      :aria-expanded="open ? 'true' : 'false'"
      class="bg-surface-base! border-border-default! pointer-events-auto relative h-10 translate-x-4 gap-1.5 rounded-s-full! rounded-e-none! border border-e-0 ps-3! pe-6! shadow-lg transition-transform group-focus-within/rail:translate-x-0 group-hover/rail:translate-x-0 group-data-[open]/rail:translate-x-0! motion-reduce:transition-none"
      data-test="assistant-tray-toggle"
      @click="open = !open"
    >
      <AssistantSpark :size="20" :working="urgent === 'running'" />
      <span
        class="bg-assistant-mark-bg text-assistant-mark-fg rounded-full px-1.5 text-xs font-semibold tabular-nums"
        data-test="assistant-tray-count"
        >{{ pills.length }}</span
      >
      <AssistantStatusDot
        v-if="urgent && DOT[urgent]"
        :state="DOT[urgent]!"
        placement="corner"
        class="pointer-events-none"
      />
    </OButton>
    <div
      class="flex translate-x-full flex-col-reverse items-center gap-2 pe-2.5 pb-2 opacity-0 transition group-focus-within/rail:pointer-events-auto group-focus-within/rail:translate-x-0 group-focus-within/rail:opacity-100 group-hover/rail:pointer-events-auto group-hover/rail:translate-x-0 group-hover/rail:opacity-100 group-data-[open]/rail:pointer-events-auto group-data-[open]/rail:translate-x-0 group-data-[open]/rail:opacity-100 motion-reduce:transition-none"
      data-test="assistant-tray-list"
    >
      <div
        v-for="item in shown"
        :key="item.sid"
        class="group/chip relative"
        :data-sid="item.sid"
        :data-signal="item.signal"
        data-test="assistant-tray-chip"
      >
        <OButton
          variant="ghost"
          size="icon-sm"
          :aria-label="nameOf(item)"
          :class="[
            'bg-assistant-mark-bg! text-assistant-mark-fg! hover:bg-surface-accent! rounded-full! text-sm font-semibold shadow-md ring-2',
            item.signal === 'approval' ? 'ring-assistant-signal-attention' : 'ring-ai-accent/40',
          ]"
          data-test="assistant-tray-chip-restore"
          @click="restore(item.sid)"
        >
          <span aria-hidden="true">{{ initialOf(item.title) }}</span>
          <OTooltip side="left" :content="raw(item.title)" />
        </OButton>
        <AssistantStatusDot
          v-if="DOT[item.signal]"
          :state="DOT[item.signal]!"
          placement="corner"
          class="pointer-events-none"
        />
        <!-- Close shows on hover or focus; touch has no hover, so it always shows there -->
        <OButton
          variant="ghost"
          size="icon-chip"
          :aria-label="t('assistant.tray.close', { title: raw(item.title) })"
          class="bg-surface-base! border-border-default! absolute -start-2 -top-2 size-4.5! rounded-full! border opacity-0 group-focus-within/chip:opacity-100 group-hover/chip:opacity-100 pointer-coarse:opacity-100"
          data-test="assistant-tray-chip-close"
          @click="emit('close', item.sid)"
        >
          <OIcon :name="assistantGlyph.close" size="xs" />
        </OButton>
      </div>
      <ODropdown v-if="hidden.length" side="left" align="end">
        <template #trigger>
          <OButton
            variant="ghost"
            size="icon-sm"
            :aria-label="t('assistant.tray.more', { count: hidden.length })"
            class="bg-surface-base! text-text-secondary rounded-full! text-xs font-medium tabular-nums shadow-md"
            data-test="assistant-tray-more"
          >
            {{ raw(`+${hidden.length}`) }}
            <OTooltip side="left" :content="t('assistant.tray.more', { count: hidden.length })" />
          </OButton>
        </template>
        <ODropdownItem
          v-for="item in hidden"
          :key="item.sid"
          :data-test="`assistant-tray-more-${item.sid}`"
          @select="restore(item.sid)"
        >
          <OTruncatedText class="min-w-0 flex-1">{{ item.title }}</OTruncatedText>
        </ODropdownItem>
      </ODropdown>
    </div>
  </nav>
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

/** The resting tab's width, which floating windows keep clear of while it shows. */
export const RAIL_REM = 3.5;

const SHOWN = 6;

const URGENCY: ThreadPill["signal"][] = ["approval", "running", "failed", "unread"];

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
import { computed, ref, watch } from "vue";

import AssistantSpark from "@/components/ai-assistant/common/AssistantSpark.vue";
import AssistantStatusDot from "@/components/ai-assistant/common/AssistantStatusDot.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { useAssistantStore } from "@/composables/assistant";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";

import { minimisedPill } from "./threadsBar";

const props = defineProps<AssistantMinimisedRailProps>();

const emit = defineEmits<{ restore: [sid: Sid]; close: [sid: Sid] }>();

const { t } = useI18nTyped();
const store = useAssistantStore();
const root = ref<HTMLElement | null>(null);
// A tap pins the list open, since touch has no hover to slide it out.
const open = ref(false);

const pills = computed(() =>
  props.order.map((sid) =>
    minimisedPill(sid, store.state.sessions[sid], String(t("assistant.thread.newChatTitle"))),
  ),
);
// The newest chats sit nearest the tab; the oldest move behind the count.
const shown = computed(() => pills.value.slice(-SHOWN).reverse());
const hidden = computed(() => pills.value.slice(0, Math.max(pills.value.length - SHOWN, 0)));

// The tab carries the most urgent state among its chats.
const urgent = computed(
  () => URGENCY.find((signal) => pills.value.some((pill) => pill.signal === signal)) ?? null,
);

watch(
  () => pills.value.length,
  (count) => {
    if (!count) open.value = false;
  },
);

function restore(sid: Sid): void {
  open.value = false;
  emit("restore", sid);
}

function initialOf(title: string): string {
  return Array.from(title.trim())[0]?.toLocaleUpperCase() ?? "";
}

function nameOf(item: ThreadPill): I18nText {
  const word = STATE_WORD[item.signal];
  return raw(word ? `${item.title}, ${String(t(word))}` : item.title);
}

defineExpose({ el: root });
</script>
