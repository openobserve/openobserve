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
  <nav
    ref="root"
    :aria-label="t('assistant.tray.label')"
    :data-open="open ? '' : undefined"
    :data-side="side"
    :class="[
      'group/bubble fixed top-[calc(var(--o-bubble-y,0)*1rem)] left-[calc(var(--o-bubble-x,0)*1rem)] z-5000 size-12 opacity-60 transition-opacity focus-within:opacity-100 hover:opacity-100 data-[open]:opacity-100 motion-reduce:transition-none',
      dragging ? 'cursor-grabbing' : '',
    ]"
    data-test="assistant-minimised-bubble"
    @keydown.esc="open = false"
  >
    <OButton
      variant="ghost"
      size="icon-lg"
      :aria-label="t('assistant.tray.bubbleName', { count: pills.length }, pills.length)"
      :aria-expanded="pills.length > 1 ? (open ? 'true' : 'false') : undefined"
      class="bg-surface-base! border-ai-accent/50 shadow-ai-accent/25 relative size-12! cursor-grab touch-none rounded-full! border shadow-lg"
      data-test="assistant-minimised-focus"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
      @keydown="onKey"
      @click="onBubbleClick"
    >
      <AssistantSpark :size="24" :working="urgent === 'running'" />
      <span
        v-if="pills.length > 1"
        class="bg-ai-accent text-assistant-primary-foreground text-2xs absolute -end-1 -top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 font-semibold tabular-nums"
        >{{ pills.length }}</span
      >
      <AssistantStatusDot
        v-else-if="urgent && MINIMISED_DOT[urgent]"
        :state="MINIMISED_DOT[urgent]!"
        placement="corner"
        class="pointer-events-none"
      />
      <OTooltip
        v-if="pills.length === 1 && !dragging"
        :side="side === 'right' ? 'left' : 'right'"
        :content="raw(pills[0].title)"
      />
    </OButton>
    <!-- Several chats fan out from the bubble towards the page's middle, above it or below it near the top -->
    <div
      v-if="pills.length > 1"
      :class="[
        'pointer-events-none absolute flex flex-col gap-2 opacity-0 transition group-focus-within/bubble:pointer-events-auto group-focus-within/bubble:opacity-100 group-hover/bubble:pointer-events-auto group-hover/bubble:opacity-100 group-data-[open]/bubble:pointer-events-auto group-data-[open]/bubble:opacity-100 motion-reduce:transition-none',
        fanUp ? 'bottom-full flex-col-reverse pb-2' : 'top-full pt-2',
        side === 'right' ? 'end-0 items-end' : 'start-0 items-start',
      ]"
      data-test="assistant-minimised-fan"
    >
      <div
        v-for="item in pills"
        :key="item.sid"
        :class="[
          'group/item relative flex items-center gap-2',
          side === 'right' ? 'flex-row-reverse' : '',
        ]"
        :data-sid="item.sid"
        :data-signal="item.signal"
        data-test="assistant-tray-chip"
      >
        <OButton
          variant="ghost"
          size="icon-sm"
          :aria-label="minimisedName(item, t)"
          :class="[
            'bg-assistant-mark-bg! text-assistant-mark-fg! relative size-10! shrink-0 rounded-full! text-sm font-semibold shadow-md ring-2',
            item.signal === 'approval' ? 'ring-assistant-signal-attention' : 'ring-ai-accent/40',
          ]"
          data-test="assistant-tray-chip-restore"
          @click="restore(item.sid)"
        >
          <span aria-hidden="true">{{ initialOf(item.title) }}</span>
          <AssistantStatusDot
            v-if="MINIMISED_DOT[item.signal]"
            :state="MINIMISED_DOT[item.signal]!"
            placement="corner"
            class="pointer-events-none"
          />
        </OButton>
        <span
          aria-hidden="true"
          class="bg-surface-base border-border-default rounded-default max-w-60 border px-2 py-1 shadow-md"
        >
          <OTruncatedText :lines="2" :tooltip="false" class="text-text-heading text-xs">{{
            item.title
          }}</OTruncatedText>
        </span>
        <AssistantIconButton
          :label="t('assistant.tray.close', { title: raw(item.title) })"
          :icon="assistantGlyph.close"
          no-tooltip
          class="shrink-0 opacity-0 group-focus-within/item:opacity-100 group-hover/item:opacity-100 pointer-coarse:opacity-100"
          data-test="assistant-tray-chip-close"
          @click="emit('close', item.sid)"
        />
      </div>
      <OButton
        variant="ghost-primary"
        size="chip"
        class="bg-surface-base! shadow-md"
        data-test="assistant-minimised-switch"
        @click="emit('switch')"
      >
        {{ t("assistant.tray.switchToEdge") }}
      </OButton>
    </div>
    <!-- One chat has no fan, so its close and the style switch sit on the bubble's hover -->
    <div
      v-else
      :class="[
        'pointer-events-none absolute flex flex-col gap-1 opacity-0 transition group-focus-within/bubble:pointer-events-auto group-focus-within/bubble:opacity-100 group-hover/bubble:pointer-events-auto group-hover/bubble:opacity-100 motion-reduce:transition-none',
        fanUp ? 'bottom-full pb-1' : 'top-full pt-1',
        side === 'right' ? 'end-0 items-end' : 'start-0 items-start',
      ]"
    >
      <AssistantIconButton
        :label="t('assistant.tray.close', { title: raw(pills[0].title) })"
        :icon="assistantGlyph.close"
        no-tooltip
        class="bg-surface-base! rounded-full! shadow-md"
        data-test="assistant-tray-chip-close"
        @click="emit('close', pills[0].sid)"
      />
      <OButton
        variant="ghost-primary"
        size="chip"
        class="bg-surface-base! shadow-md"
        data-test="assistant-minimised-switch"
        @click="emit('switch')"
      >
        {{ t("assistant.tray.switchToEdge") }}
      </OButton>
    </div>
  </nav>
</template>

<script lang="ts">
const BUBBLE_REM = 3;

const EDGE_GAP_REM = 0.75;

/** Above a table pager at rest. */
const DEFAULT_BOTTOM_REM = 4.5;

const KEY_STEP_REM = 1;

/** Movement under this many px is a click, not a drag. */
const DRAG_SLOP = 4;

interface BubblePosition {
  side: "left" | "right";
  /** Top edge in rem from the viewport's top. */
  y: number;
}
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";

import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import AssistantSpark from "@/components/ai-assistant/common/AssistantSpark.vue";
import AssistantStatusDot from "@/components/ai-assistant/common/AssistantStatusDot.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import type { Sid } from "@/composables/assistant";
import OButton from "@/lib/core/Button/OButton.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { raw, useI18nTyped } from "@/types/i18n";

import {
  BUBBLE_POSITION_KEY,
  initialOf,
  MINIMISED_DOT,
  minimisedName,
  urgentOf,
} from "./minimisedChats";
import type { ThreadPill } from "./threadsBar";

const props = defineProps<{ pills: ThreadPill[] }>();

const emit = defineEmits<{ restore: [sid: Sid]; close: [sid: Sid]; switch: [] }>();

const { t } = useI18nTyped();
const root = ref<HTMLElement | null>(null);
const open = ref(false);
const dragging = ref(false);
const position = ref<BubblePosition>(readPosition());
// While dragging the bubble follows the pointer freely; on release it snaps to the nearer side.
const live = ref<{ x: number; y: number } | null>(null);
let gesture: { id: number; x: number; y: number; startX: number; startY: number } | null = null;
let moved = false;

const side = computed(() => position.value.side);
const urgent = computed(() => urgentOf(props.pills));
const fanUp = computed(() => position.value.y > viewportRem().h / 2);

function viewportRem(): { w: number; h: number } {
  return { w: window.innerWidth / 16, h: window.innerHeight / 16 };
}

function clampY(y: number): number {
  return Math.min(Math.max(y, EDGE_GAP_REM), viewportRem().h - BUBBLE_REM - EDGE_GAP_REM);
}

function readPosition(): BubblePosition {
  const fallback: BubblePosition = {
    side: "right",
    y: window.innerHeight / 16 - BUBBLE_REM - DEFAULT_BOTTOM_REM,
  };
  try {
    const stored = JSON.parse(localStorage.getItem(BUBBLE_POSITION_KEY) ?? "null");
    if (stored && (stored.side === "left" || stored.side === "right") && Number.isFinite(stored.y))
      return { side: stored.side, y: stored.y };
  } catch {
    // Unreadable or blocked storage falls back to the corner.
  }
  return fallback;
}

function save(next: BubblePosition): void {
  position.value = { side: next.side, y: clampY(next.y) };
  try {
    localStorage.setItem(BUBBLE_POSITION_KEY, JSON.stringify(position.value));
  } catch {
    // Blocked storage keeps the position for this page only.
  }
}

function restingX(): number {
  return side.value === "left" ? EDGE_GAP_REM : viewportRem().w - BUBBLE_REM - EDGE_GAP_REM;
}

function writePosition(): void {
  const el = root.value;
  if (!el) return;
  const x = live.value?.x ?? restingX();
  const y = live.value?.y ?? clampY(position.value.y);
  el.style.setProperty("--o-bubble-x", String(x));
  el.style.setProperty("--o-bubble-y", String(y));
}

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return;
  const target = event.currentTarget as HTMLElement;
  target.setPointerCapture?.(event.pointerId);
  gesture = {
    id: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    startX: restingX(),
    startY: clampY(position.value.y),
  };
  moved = false;
}

function onPointerMove(event: PointerEvent): void {
  if (!gesture || event.pointerId !== gesture.id) return;
  const dx = event.clientX - gesture.x;
  const dy = event.clientY - gesture.y;
  if (!moved && Math.hypot(dx, dy) < DRAG_SLOP) return;
  moved = true;
  dragging.value = true;
  open.value = false;
  live.value = { x: gesture.startX + dx / 16, y: gesture.startY + dy / 16 };
}

function onPointerUp(event: PointerEvent): void {
  if (!gesture || event.pointerId !== gesture.id) return;
  gesture = null;
  const at = live.value;
  live.value = null;
  dragging.value = false;
  if (!at) return;
  const middle = at.x + BUBBLE_REM / 2;
  save({ side: middle < viewportRem().w / 2 ? "left" : "right", y: at.y });
}

// A drag ends in a click on the same button; only a press that did not move opens or restores.
function onBubbleClick(): void {
  if (moved) {
    moved = false;
    return;
  }
  if (props.pills.length === 1) return emit("restore", props.pills[0].sid);
  open.value = !open.value;
}

function onKey(event: KeyboardEvent): void {
  const { side: now, y } = position.value;
  if (event.key === "ArrowUp") save({ side: now, y: y - KEY_STEP_REM });
  else if (event.key === "ArrowDown") save({ side: now, y: y + KEY_STEP_REM });
  else if (event.key === "ArrowLeft") save({ side: "left", y });
  else if (event.key === "ArrowRight") save({ side: "right", y });
  else return;
  event.preventDefault();
}

function restore(sid: Sid): void {
  open.value = false;
  emit("restore", sid);
}

watch([position, live], writePosition, { flush: "post", deep: true });

watch(
  () => props.pills.length,
  (count) => {
    if (count < 2) open.value = false;
  },
);

onMounted(() => {
  writePosition();
  window.addEventListener("resize", writePosition, { passive: true });
});

onBeforeUnmount(() => window.removeEventListener("resize", writePosition));
</script>
