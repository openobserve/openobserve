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
      <!-- It rises over a bottom action bar under it, so a page's Cancel or pager stays reachable -->
      <!-- It steps toward the start past a floating window, so it never sits on a chat -->
      <!-- eslint-disable vuejs-accessibility/no-static-element-interactions, local/no-hardcoded-px -- unit conversion of the unitless lift and shift the edge writes -->
      <nav
        v-if="pills.length"
        ref="root"
        :aria-label="t('assistant.tray.label')"
        :data-open="open ? '' : undefined"
        class="group/edge pointer-events-none fixed end-[calc(6rem_+_var(--assistant-edge-shift,0)*1px)] bottom-[calc(var(--assistant-edge-lift,0)*1px_+_0.5rem)] z-5200 flex items-end motion-safe:transition-[bottom] motion-safe:duration-200"
        data-test="assistant-minimised-edge"
        @focusin="onFocusIn"
        @focusout="onFocusOut"
        @keydown.esc="hide"
        @pointerover="onHoverIn"
        @pointerout="onHoverOut"
      >
        <!-- eslint-enable vuejs-accessibility/no-static-element-interactions, local/no-hardcoded-px -->
        <OButton
          ref="tab"
          variant="ghost"
          size="icon-chip"
          :aria-label="t('assistant.tray.toggle', { count: pills.length }, pills.length)"
          :aria-expanded="open ? 'true' : 'false'"
          :class="[
            'text-assistant-primary-foreground! enabled:hover:text-assistant-primary-foreground! pointer-events-auto relative flex-col gap-x-1! shadow-md transition-[filter] duration-200 ease-out enabled:hover:brightness-105 motion-reduce:transition-none',
            'h-6! w-auto! flex-row! rounded-full! px-3!',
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
          <!-- The title grows in on the pulse and on hover or focus, then folds back to the count -->
          <span
            aria-hidden="true"
            :class="[
              'grid transition-[grid-template-columns] duration-300 ease-out motion-reduce:transition-none',
              expanded ? 'grid-cols-[1fr]' : 'grid-cols-[0fr]',
            ]"
            :data-expanded="expanded ? '' : undefined"
            data-test="assistant-minimised-title"
          >
            <span class="text-2xs min-w-0 overflow-hidden leading-none whitespace-nowrap">{{
              shownTitle
            }}</span>
          </span>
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
            'end-0 bottom-full mb-2 translate-y-2',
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
const HOVER_CLICK_GRACE_MS = 800;
const TITLE_HOLD_MS = 4000;
const TITLE_MAX_CHARS = 24;
// Re-measured once the page stops changing, so a streaming page does not hit-test every frame.
const LIFT_SETTLE_MS = 150;
// Wide enough for the tab with its title grown in.
const TAB_REACH_REM = 16;
// The resting gap under the tab, as its bottom class draws it.
const REST_INSET_REM = 0.5;
const WINDOWS = "[data-assistant-window]";
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";

import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import AssistantStatusDot from "@/components/ai-assistant/common/AssistantStatusDot.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { useAssistantHistory, type FloatingWindow, type Sid } from "@/composables/assistant";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { formatRelativeCompact } from "@/utils/formatters";

import { MINIMISED_DOT, minimisedName, urgentOf } from "./minimisedChats";
import { liftOverBottomBar, placeTab, type WindowSpan } from "./minimisedEdgeLift";
import { collapseRow, noteRestoreOrigin, pulseTab, tickCount } from "./minimiseMotion";
import type { ThreadPill } from "./threadsBar";

const props = withDefaults(
  defineProps<{
    pills: ThreadPill[];
    /** The open floating windows; the tab keeps clear of where they are drawn. */
    windows?: readonly FloatingWindow[];
  }>(),
  { windows: () => [] },
);

const emit = defineEmits<{ restore: [sid: Sid]; close: [sid: Sid] }>();

const { t } = useI18nTyped();
const history = useAssistantHistory();
const root = ref<HTMLElement | null>(null);
const tab = ref<{ $el?: Element } | null>(null);
const count = ref<HTMLElement | null>(null);
const open = ref(false);
const announced = ref(false);
const resting = ref(false);
const lastTitle = ref("");
let seen = new Set<Sid>(props.pills.map((pill) => pill.sid));
let holdTimer: ReturnType<typeof setTimeout> | undefined;

// Hover or focus names a lone chat; with several, the panel lists them.
const expanded = computed(() => announced.value || (resting.value && props.pills.length === 1));
const shownTitle = computed(() => {
  const full = props.pills.length === 1 ? props.pills[0].title : lastTitle.value;
  return full.length > TITLE_MAX_CHARS ? `${full.slice(0, TITLE_MAX_CHARS)}…` : full;
});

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
    if (!now) {
      seen = new Set();
      return hide();
    }
    await nextTick();
    const tabEl = tab.value?.$el as Element | undefined;
    const fresh = props.pills.find((pill) => !seen.has(pill.sid));
    seen = new Set(props.pills.map((pill) => pill.sid));
    if (now > before && pulseTab(tabEl ?? null) && fresh) announce(fresh.title);
    if (now !== before) tickCount(count.value, now > before);
  },
);

function announce(title: string): void {
  lastTitle.value = title;
  announced.value = true;
  clearTimeout(holdTimer);
  holdTimer = setTimeout(() => (announced.value = false), TITLE_HOLD_MS);
}

function hide(): void {
  clearTimeout(hoverTimer);
  open.value = false;
}

// A pointer has to rest on the tab before it opens, so a cursor passing over it does nothing.
let hoverTimer: ReturnType<typeof setTimeout> | undefined;
function onHoverIn(event: PointerEvent): void {
  if (event.pointerType !== "mouse") return;
  resting.value = true;
  clearTimeout(hoverTimer);
  if (!open.value)
    hoverTimer = setTimeout(() => {
      open.value = true;
      hoverOpenedAt = Date.now();
    }, HOVER_OPEN_MS);
}

// A click right after the hover opened the panel is the same intent, so it must not close it again.
let hoverOpenedAt = 0;
function onTabClick(): void {
  clearTimeout(hoverTimer);
  if (open.value && Date.now() - hoverOpenedAt < HOVER_CLICK_GRACE_MS) return;
  open.value = !open.value;
}

function onHoverOut(event: PointerEvent): void {
  if (event.pointerType !== "mouse") return;
  const next = event.relatedTarget;
  if (next instanceof Node && root.value?.contains(next)) return;
  resting.value = false;
  clearTimeout(hoverTimer);
  if (open.value) hoverTimer = setTimeout(hide, HOVER_CLOSE_MS);
}

// Only keyboard focus names the chat; a click's focus would pin the title open.
function onFocusIn(event: FocusEvent): void {
  if (event.target instanceof Element && event.target.matches(":focus-visible"))
    resting.value = true;
}

function onFocusOut(event: FocusEvent): void {
  const next = event.relatedTarget;
  if (next instanceof Node && root.value?.contains(next)) return;
  resting.value = false;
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

// The window grows back out of the row it was picked from.
function restore(sid: Sid, event?: MouseEvent): void {
  const row = (event?.currentTarget as HTMLElement | null)?.closest("li");
  if (row) noteRestoreOrigin(sid, row.getBoundingClientRect());
  hide();
  emit("restore", sid);
}

let liftTimer: ReturnType<typeof setTimeout> | undefined;
let pageWatch: MutationObserver | null = null;
let shift = 0;

function measureLift(): void {
  const el = root.value;
  if (!el || typeof document.elementsFromPoint !== "function") return;
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const rtl = getComputedStyle(el).direction === "rtl";
  const box = el.getBoundingClientRect();
  const width = window.innerWidth;
  const reach = TAB_REACH_REM * rem;
  const footprint = (end: number) =>
    rtl ? { left: end, right: end + reach } : { left: width - end - reach, right: width - end };
  const place = placeTab(
    {
      end: (rtl ? box.left : width - box.right) - shift,
      width: box.width,
      height: box.height,
      inset: REST_INSET_REM * rem,
    },
    { width, height: window.innerHeight },
    windowSpans(rtl),
    (end) =>
      liftOverBottomBar(
        footprint(end),
        window.innerHeight,
        (x, y) => document.elementsFromPoint(x, y),
        el,
      ),
  );
  shift = place.shift;
  el.style.setProperty("--assistant-edge-lift", String(place.lift));
  el.style.setProperty("--assistant-edge-shift", String(place.shift));
}

// Read from the windows as drawn, so a clamp or a collapse to the title bar counts.
function windowSpans(rtl: boolean): WindowSpan[] {
  const width = window.innerWidth;
  return [...document.querySelectorAll<HTMLElement>(WINDOWS)]
    .filter((el) => getComputedStyle(el).visibility !== "hidden")
    .map((el) => {
      const { left, right, top, bottom } = el.getBoundingClientRect();
      return rtl
        ? { near: left, far: right, top, bottom }
        : { near: width - right, far: width - left, top, bottom };
    });
}

function scheduleLift(): void {
  clearTimeout(liftTimer);
  liftTimer = setTimeout(measureLift, LIFT_SETTLE_MS);
}

function stopLiftWatch(): void {
  clearTimeout(liftTimer);
  pageWatch?.disconnect();
  pageWatch = null;
  window.removeEventListener("resize", scheduleLift);
}

// A moved or resized window changes only its style, which the page watch does not see.
watch(() => props.windows, scheduleLift, { deep: true });

// Any page, route or footer change can move an action bar under the tab.
watch(root, (el) => {
  stopLiftWatch();
  shift = 0;
  if (!el) return;
  measureLift();
  window.addEventListener("resize", scheduleLift);
  if (typeof MutationObserver === "undefined") return;
  pageWatch = new MutationObserver(scheduleLift);
  pageWatch.observe(document.body, { childList: true, subtree: true });
});

onBeforeUnmount(() => {
  stopLiftWatch();
  clearTimeout(hoverTimer);
  clearTimeout(holdTimer);
  document.removeEventListener("pointerdown", onOutsidePointer, true);
});
</script>
