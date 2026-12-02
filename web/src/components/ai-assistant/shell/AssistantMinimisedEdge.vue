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
  <!-- On body, so no transformed ancestor can move the edge it is fixed to -->
  <Teleport to="body">
    <Transition
      enter-from-class="translate-y-full opacity-0"
      leave-to-class="translate-y-full opacity-0"
      enter-active-class="transition duration-300 ease-out motion-reduce:transition-opacity"
      leave-active-class="transition duration-200 ease-in motion-reduce:transition-opacity"
    >
      <!-- Under the dialog layer (5999 and up), so an open dialog's buttons are never covered -->
      <!-- At rest only the tab takes the pointer, so the page under the closed panel stays usable -->
      <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -->
      <nav
        v-if="pills.length"
        ref="root"
        :aria-label="t('assistant.tray.label')"
        :data-open="open ? '' : undefined"
        class="group/edge pointer-events-none fixed end-24 bottom-0 z-5200 flex items-end"
        data-test="assistant-minimised-edge"
        @focusout="onFocusOut"
        @keydown.esc="hide"
        @pointerover="onHoverIn"
        @pointerout="onHoverOut"
      >
        <OButton
          ref="tab"
          variant="ghost"
          size="icon-chip"
          :aria-label="t('assistant.tray.toggle', { count: pills.length }, pills.length)"
          :aria-expanded="open ? 'true' : 'false'"
          :class="[
            'text-assistant-primary-foreground! enabled:hover:text-assistant-primary-foreground! pointer-events-auto relative flex-col gap-x-1! shadow-md transition-[filter,height] duration-200 ease-out enabled:hover:brightness-105 motion-reduce:transition-none',
            'rounded-t-default! h-4! w-auto! min-w-11! flex-row! rounded-b-none! px-4! group-hover/edge:h-6! group-data-[open]/edge:h-6!',
            // A resting tab 1rem tall is a sliver to hit, so its hit area reaches 1.5rem up.
            'before:absolute before:inset-x-0 before:bottom-0 before:h-6',
            urgent === 'approval'
              ? 'bg-assistant-signal-attention! enabled:hover:bg-assistant-signal-attention! shadow-assistant-signal-attention/50'
              : 'bg-ai-accent! bg-gradient-ai enabled:hover:bg-ai-accent! shadow-ai-accent/50',
            urgent === 'running'
              ? 'motion-safe:animate-[assistant-soft-pulse_2s_ease-in-out_infinite]'
              : '',
          ]"
          :data-signal="urgent ?? undefined"
          data-test="assistant-minimised-focus"
          @click="onTabClick"
        >
          <OIcon :name="assistantGlyph.assistant" size="xs" />
          <span
            ref="count"
            aria-hidden="true"
            class="text-2xs leading-none font-semibold tabular-nums"
            data-test="assistant-minimised-count"
            >{{ pills.length }}</span
          >
          <!-- The chevron grows in with the tab instead of popping in, so the icons do not jump -->
          <span
            aria-hidden="true"
            class="inline-flex w-0 overflow-hidden opacity-0 transition-[width,opacity] duration-200 ease-out group-hover/edge:w-3 group-hover/edge:opacity-100 group-data-[open]/edge:w-3 group-data-[open]/edge:opacity-100 motion-reduce:transition-none"
          >
            <OIcon :name="chevron" size="xs" />
          </span>
        </OButton>
        <div
          :class="[
            'absolute opacity-0 transition group-data-[open]/edge:pointer-events-auto group-data-[open]/edge:translate-0 group-data-[open]/edge:opacity-100 motion-reduce:transition-none',
            'end-0 bottom-8 translate-y-2',
          ]"
        >
          <div
            class="bg-surface-base border-border-default rounded-surface flex w-76 max-w-[calc(100vw-2rem)] flex-col overflow-hidden border p-1.5 shadow-md"
            data-test="assistant-minimised-panel"
          >
            <span class="text-text-secondary px-2 pt-1 pb-1 text-xs">{{
              t("assistant.tray.heading", { count: pills.length })
            }}</span>
            <TransitionGroup
              tag="ul"
              :css="false"
              class="flex max-h-80 min-w-0 flex-col gap-0.5 overflow-x-hidden overflow-y-auto"
              @leave="collapseRow"
            >
              <li
                v-for="item in pills"
                :key="item.sid"
                class="group/row hover:bg-dropdown-item-hover-bg rounded-default relative flex min-w-0 items-start gap-2 py-1.5 ps-2 pe-1"
                :data-sid="item.sid"
                :data-signal="item.signal"
                data-test="assistant-tray-chip"
              >
                <!-- The restore button spans the row under its text, so the whole row restores except the × -->
                <OButton
                  variant="ghost"
                  size="sm"
                  :aria-label="minimisedName(item, t)"
                  class="focus-visible:ring-focus-ring-accent rounded-default! absolute! inset-0 h-auto! w-auto! bg-transparent! p-0! focus-visible:ring-2 focus-visible:ring-inset enabled:hover:bg-transparent! enabled:active:bg-transparent!"
                  data-test="assistant-tray-chip-restore"
                  @click="(e: MouseEvent) => restore(item.sid, e)"
                />
                <AssistantStatusDot
                  v-if="MINIMISED_DOT[item.signal]"
                  :state="MINIMISED_DOT[item.signal]!"
                  placement="inline"
                  class="pointer-events-none mt-1.5 shrink-0"
                />
                <span
                  v-else
                  aria-hidden="true"
                  class="bg-ai-accent/50 pointer-events-none mt-1.5 size-2 shrink-0 rounded-full"
                />
                <span class="pointer-events-none flex min-w-0 flex-1 flex-col gap-0.5">
                  <OTruncatedText
                    :lines="2"
                    :tooltip="false"
                    class="text-text-heading text-sm break-words"
                    >{{ item.title }}</OTruncatedText
                  >
                  <span v-if="timeOf(item.sid)" class="text-text-secondary text-xs">{{
                    timeOf(item.sid)
                  }}</span>
                </span>
                <AssistantIconButton
                  :label="t('assistant.tray.close', { title: raw(item.title) })"
                  :icon="assistantGlyph.close"
                  no-tooltip
                  class="z-1 -my-1 shrink-0 opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100"
                  data-test="assistant-tray-chip-close"
                  @click="emit('close', item.sid)"
                />
              </li>
            </TransitionGroup>
          </div>
        </div>
      </nav>
    </Transition>
  </Teleport>
</template>

<script lang="ts">
const HOVER_OPEN_MS = 180;
const HOVER_CLOSE_MS = 300;
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";

import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import AssistantStatusDot from "@/components/ai-assistant/common/AssistantStatusDot.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { useAssistantHistory, type Sid } from "@/composables/assistant";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { formatRelative } from "@/utils/formatters";

import { MINIMISED_DOT, minimisedName, urgentOf } from "./minimisedChats";
import { catchBounce, collapseRow, noteRestoreOrigin, tickCount } from "./minimiseMotion";
import type { ThreadPill } from "./threadsBar";

const props = defineProps<{ pills: ThreadPill[] }>();

const emit = defineEmits<{ restore: [sid: Sid]; close: [sid: Sid] }>();

const { t } = useI18nTyped();
const history = useAssistantHistory();
const root = ref<HTMLElement | null>(null);
const tab = ref<{ $el?: Element } | null>(null);
const count = ref<HTMLElement | null>(null);
const open = ref(false);
// A click keeps the panel open until a second click, Escape or a click outside; only a hover-opened one closes on leave.
let pinned = false;

const urgent = computed(() => urgentOf(props.pills));
// The chevron points where the panel will go, and flips once it is out.
const chevron = computed(() => (open.value ? assistantGlyph.expand : assistantGlyph.collapse));

watch(open, (now) => {
  if (now) document.addEventListener("pointerdown", onOutsidePointer, true);
  else document.removeEventListener("pointerdown", onOutsidePointer, true);
});

// A chat landing in the tab makes it catch; the count rolls the way it moved.
watch(
  () => props.pills.length,
  async (now, before) => {
    if (!now) return hide();
    await nextTick();
    const tabEl = tab.value?.$el as Element | undefined;
    if (now > before) catchBounce(tabEl ?? null);
    if (now !== before) tickCount(count.value, now > before);
  },
);

function hide(): void {
  clearTimeout(hoverTimer);
  open.value = false;
  pinned = false;
}

// A pointer has to rest on the tab before it opens, so a cursor passing over it does nothing.
let hoverTimer: ReturnType<typeof setTimeout> | undefined;
function onHoverIn(event: PointerEvent): void {
  if (event.pointerType !== "mouse") return;
  clearTimeout(hoverTimer);
  if (!open.value) hoverTimer = setTimeout(() => (open.value = true), HOVER_OPEN_MS);
}

function onTabClick(): void {
  clearTimeout(hoverTimer);
  if (open.value && !pinned) {
    pinned = true;
    return;
  }
  if (open.value) return hide();
  open.value = true;
  pinned = true;
}

function onHoverOut(event: PointerEvent): void {
  if (event.pointerType !== "mouse") return;
  const next = event.relatedTarget;
  if (next instanceof Node && root.value?.contains(next)) return;
  clearTimeout(hoverTimer);
  if (open.value && !pinned) hoverTimer = setTimeout(hide, HOVER_CLOSE_MS);
}

function onFocusOut(event: FocusEvent): void {
  const next = event.relatedTarget;
  if (next instanceof Node && root.value?.contains(next)) return;
  hide();
}

// A click anywhere outside closes the panel, the way a menu does.
function onOutsidePointer(event: PointerEvent): void {
  if (event.target instanceof Node && root.value?.contains(event.target)) return;
  hide();
}

// The Recent chats cards' formatter, so one chat reads the same age in both places.
function timeOf(sid: Sid): I18nText | null {
  const at = history.rows.value.find((row) => row.sid === sid)?.updatedAt;
  return at ? raw(formatRelative(at)) : null;
}

// The window grows back out of the row it was picked from.
function restore(sid: Sid, event?: MouseEvent): void {
  const row = (event?.currentTarget as HTMLElement | null)?.closest("li");
  if (row) noteRestoreOrigin(sid, row.getBoundingClientRect());
  hide();
  emit("restore", sid);
}

onBeforeUnmount(() => {
  clearTimeout(hoverTimer);
  document.removeEventListener("pointerdown", onOutsidePointer, true);
});
</script>
