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
    <!-- At rest only the tab takes the pointer, so the page under the closed panel stays usable -->
    <nav
      ref="root"
      :aria-label="t('assistant.tray.label')"
      :data-open="open ? '' : undefined"
      :data-placement="placement"
      :class="[
        'group/edge pointer-events-none fixed z-5000',
        bottom ? 'end-24 bottom-0' : 'end-0 bottom-18',
      ]"
      data-test="assistant-minimised-edge"
      @focusout="onFocusOut"
      @keydown.esc="hide"
    >
      <OButton
        variant="ghost"
        size="icon-chip"
        :aria-label="t('assistant.tray.toggle', { count: pills.length }, pills.length)"
        :aria-expanded="open ? 'true' : 'false'"
        :class="[
          'bg-surface-panel! text-text-secondary! enabled:hover:bg-surface-subtle! enabled:hover:text-text-heading! pointer-events-auto relative p-0! shadow-md',
          bottom
            ? 'h-7! w-10! rounded-t-full! rounded-b-none! border border-b-0'
            : 'h-10! w-7! rounded-s-full! rounded-e-none! border border-e-0',
          urgent === 'approval' ? 'border-assistant-signal-attention' : 'border-ai-accent/50',
        ]"
        :data-signal="urgent ?? undefined"
        data-test="assistant-minimised-focus"
        @click="open = !open"
      >
        <OIcon :name="chevron" size="sm" />
        <span
          :class="[
            'text-assistant-primary-foreground text-2xs absolute -start-1.5 -top-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 font-semibold tabular-nums shadow-sm',
            urgent === 'approval' ? 'bg-assistant-signal-attention' : 'bg-ai-accent',
            urgent === 'running' ? 'motion-safe:animate-pulse' : '',
          ]"
          aria-hidden="true"
          data-test="assistant-minimised-count"
          >{{ pills.length }}</span
        >
      </OButton>
      <div
        :class="[
          'absolute opacity-0 transition group-data-[open]/edge:pointer-events-auto group-data-[open]/edge:translate-0 group-data-[open]/edge:opacity-100 motion-reduce:transition-none',
          bottom ? 'end-0 bottom-8 translate-y-2' : 'end-8 bottom-0 translate-x-2',
        ]"
      >
        <div
          class="bg-surface-base border-border-default rounded-surface flex w-76 max-w-[calc(100vw-2rem)] flex-col gap-0.5 overflow-hidden border p-1.5 shadow-md"
          data-test="assistant-minimised-panel"
        >
          <span class="text-text-secondary px-2 pt-1 pb-1.5 text-xs">{{
            t("assistant.tray.heading", { count: pills.length })
          }}</span>
          <ul class="flex max-h-[50vh] min-w-0 flex-col gap-0.5 overflow-x-hidden overflow-y-auto">
            <li
              v-for="item in pills"
              :key="item.sid"
              class="group/row hover:bg-dropdown-item-hover-bg rounded-default relative min-w-0"
              :data-sid="item.sid"
              :data-signal="item.signal"
              data-test="assistant-tray-chip"
            >
              <!-- The end padding keeps the close button's slot, so the title never moves under it -->
              <OButton
                variant="ghost"
                size="sm"
                block
                :aria-label="minimisedName(item, t)"
                class="focus-visible:ring-focus-ring-accent h-auto! min-w-0 items-start! justify-start! gap-2 py-1.5! ps-2! pe-9! text-start font-normal whitespace-normal! focus-visible:ring-2 focus-visible:ring-inset enabled:hover:bg-transparent! enabled:active:bg-transparent!"
                data-test="assistant-tray-chip-restore"
                @click="restore(item.sid)"
              >
                <AssistantStatusDot
                  v-if="MINIMISED_DOT[item.signal]"
                  :state="MINIMISED_DOT[item.signal]!"
                  placement="inline"
                  class="mt-1.5 shrink-0"
                />
                <span
                  v-else
                  aria-hidden="true"
                  class="bg-ai-accent/50 mt-1.5 size-2 shrink-0 rounded-full"
                />
                <span class="flex min-w-0 flex-1 flex-col gap-0.5">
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
              </OButton>
              <AssistantIconButton
                :label="t('assistant.tray.close', { title: raw(item.title) })"
                :icon="assistantGlyph.close"
                no-tooltip
                class="absolute end-1 top-1 opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100"
                data-test="assistant-tray-chip-close"
                @click="emit('close', item.sid)"
              />
            </li>
          </ul>
          <!-- Prototype placement switch for comparing the two edges; remove once one is picked -->
          <OButton
            variant="ghost-primary"
            size="chip"
            class="mx-1 mt-1 self-start"
            data-test="assistant-minimised-placement"
            @click="setPlacement(bottom ? 'right' : 'bottom')"
          >
            {{ bottom ? t("assistant.tray.showAtRight") : t("assistant.tray.showAtBottom") }}
          </OButton>
        </div>
      </div>
    </nav>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";

import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import AssistantStatusDot from "@/components/ai-assistant/common/AssistantStatusDot.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { useAssistantHistory, type Sid } from "@/composables/assistant";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { formatRelativeCompact } from "@/utils/formatters";

import { MINIMISED_DOT, minimisedName, urgentOf, useMinimisedPlacement } from "./minimisedChats";
import type { ThreadPill } from "./threadsBar";

const props = defineProps<{ pills: ThreadPill[] }>();

const emit = defineEmits<{ restore: [sid: Sid]; close: [sid: Sid] }>();

const { t } = useI18nTyped();
const history = useAssistantHistory();
const root = ref<HTMLElement | null>(null);
const open = ref(false);

const urgent = computed(() => urgentOf(props.pills));
const { placement, setPlacement } = useMinimisedPlacement();
const bottom = computed(() => placement.value === "bottom");
// The chevron points where the panel will go, and flips once it is out.
const chevron = computed(() => {
  if (bottom.value) return open.value ? assistantGlyph.expand : assistantGlyph.collapse;
  return open.value ? assistantGlyph.next : assistantGlyph.previous;
});

watch(open, (now) => {
  if (now) document.addEventListener("pointerdown", onOutsidePointer, true);
  else document.removeEventListener("pointerdown", onOutsidePointer, true);
});

watch(
  () => props.pills.length,
  (count) => {
    if (!count) hide();
  },
);

function hide(): void {
  open.value = false;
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

function timeOf(sid: Sid): I18nText | null {
  const at = history.rows.value.find((row) => row.sid === sid)?.updatedAt;
  return at ? t("assistant.tray.updated", { time: raw(formatRelativeCompact(at)) }) : null;
}

function restore(sid: Sid): void {
  hide();
  emit("restore", sid);
}

onBeforeUnmount(() => document.removeEventListener("pointerdown", onOutsidePointer, true));
</script>
