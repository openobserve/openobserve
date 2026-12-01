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
  <!-- At rest only the sliver's small hit zone takes the pointer, so the page under the closed panel stays usable -->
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
    @pointerenter="onPointerEnter"
    @pointerleave="onPointerLeave"
    @focusin="onFocusIn"
    @focusout="onFocusOut"
    @keydown.esc="hide"
  >
    <OButton
      variant="ghost"
      size="icon-chip"
      :aria-label="t('assistant.tray.toggle', { count: pills.length }, pills.length)"
      :aria-expanded="open ? 'true' : 'false'"
      :class="[
        'pointer-events-auto rounded-none! bg-transparent! p-0! enabled:hover:bg-transparent!',
        bottom ? 'h-5! w-16! items-end!' : 'h-16! w-5! justify-end!',
      ]"
      :data-signal="urgent ?? undefined"
      data-test="assistant-minimised-focus"
      @pointerdown="(e: PointerEvent) => (pointerType = e.pointerType)"
      @click="onSliverClick"
    >
      <span
        aria-hidden="true"
        :class="[
          'shadow-lg transition-[width,height] motion-reduce:transition-none',
          bottom
            ? 'h-2 w-16 rounded-t-full group-hover/edge:h-3 group-data-[open]/edge:h-3'
            : 'h-16 w-2 rounded-s-full group-hover/edge:w-3 group-data-[open]/edge:w-3',
          urgent === 'approval'
            ? 'bg-assistant-signal-attention shadow-assistant-signal-attention/60'
            : 'bg-ai-accent bg-gradient-ai shadow-ai-accent/60',
          urgent === 'running' ? 'motion-safe:animate-pulse' : '',
        ]"
        data-test="assistant-minimised-sliver"
      />
    </OButton>
    <div
      :class="[
        'absolute opacity-0 transition group-data-[open]/edge:pointer-events-auto group-data-[open]/edge:translate-0 group-data-[open]/edge:opacity-100 motion-reduce:transition-none',
        bottom ? 'end-0 bottom-5 translate-y-2' : 'end-5 bottom-0 translate-x-2',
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
</template>

<script lang="ts">
// The panel waits this long after the pointer leaves, so a slightly wide move does not close it.
const LEAVE_DELAY_MS = 250;
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";

import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import AssistantStatusDot from "@/components/ai-assistant/common/AssistantStatusDot.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { useAssistantHistory, type Sid } from "@/composables/assistant";
import OButton from "@/lib/core/Button/OButton.vue";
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
const pointerType = ref("mouse");
let leaveTimer: ReturnType<typeof setTimeout> | null = null;

const urgent = computed(() => urgentOf(props.pills));
const { placement, setPlacement } = useMinimisedPlacement();
const bottom = computed(() => placement.value === "bottom");

watch(
  () => props.pills.length,
  (count) => {
    if (!count) hide();
  },
);

function show(): void {
  if (leaveTimer) clearTimeout(leaveTimer);
  leaveTimer = null;
  open.value = true;
}

function hide(): void {
  if (leaveTimer) clearTimeout(leaveTimer);
  leaveTimer = null;
  open.value = false;
}

// Focus a minimise hands over after a click must not pop the panel over the page; keyboard focus does.
function onFocusIn(event: FocusEvent): void {
  const target = event.target;
  if (!(target instanceof Element)) return;
  try {
    if (target.matches(":focus-visible")) show();
  } catch {
    show();
  }
}

function onPointerEnter(event: PointerEvent): void {
  if (event.pointerType === "mouse") show();
}

function onPointerLeave(event: PointerEvent): void {
  if (event.pointerType !== "mouse") return;
  if (leaveTimer) clearTimeout(leaveTimer);
  leaveTimer = setTimeout(hide, LEAVE_DELAY_MS);
}

function onFocusOut(event: FocusEvent): void {
  const next = event.relatedTarget;
  if (next instanceof Node && root.value?.contains(next)) return;
  hide();
}

// Touch has no hover, so a tap toggles the panel; a mouse click only keeps it open.
function onSliverClick(): void {
  if (pointerType.value === "mouse") show();
  else open.value = !open.value;
}

function timeOf(sid: Sid): I18nText | null {
  const at = history.rows.value.find((row) => row.sid === sid)?.updatedAt;
  return at ? t("assistant.tray.updated", { time: raw(formatRelativeCompact(at)) }) : null;
}

function restore(sid: Sid): void {
  hide();
  emit("restore", sid);
}

onBeforeUnmount(() => {
  if (leaveTimer) clearTimeout(leaveTimer);
});
</script>
