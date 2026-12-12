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
  <div
    ref="root"
    :class="['relative min-w-0', sweeping ? ASSISTANT_MOTION.sweep : '']"
    data-test="assistant-composer-frame"
    :data-state="state"
    :data-listening="listening ? '' : undefined"
  >
    <OTextarea
      ref="textbox"
      v-bind="$attrs"
      :model-value="modelValue"
      :rows="1"
      autogrow
      :max-rows="MAX_ROWS"
      width="full"
      :input-attrs="fieldAttrs"
      :class="[FRAME_CLASS, inert ? INERT_CLASS : '', listening ? LISTENING_CLASS : '']"
      @update:model-value="(value: string) => emit('update:modelValue', value)"
    >
      <template #header>
        <div v-if="$slots.strip" class="min-w-0">
          <slot name="strip" />
        </div>
      </template>
      <template #underlay>
        <div
          ref="underlay"
          aria-hidden="true"
          :class="[UNDERLAY_CLASS, drawsText ? 'text-input-text' : 'text-transparent']"
          :data-draws-text="drawsText ? '' : undefined"
          data-test="assistant-composer-token-layer"
        >
          <AssistantMentionText
            v-if="mentions.length"
            :text="underlayText"
            :chips="mentions"
            variant="layer"
          />
        </div>
      </template>
      <template #footer>
        <slot name="bar" />
      </template>
    </OTextarea>
  </div>
</template>

<script lang="ts">
import type { ContextChip } from "@/composables/assistant";

export interface AssistantComposerFrameProps {
  modelValue: string;
  /** Mirrors the composer's state for styling and specs. */
  state?: string;
  /** Held for a decision: the field reads as unavailable. */
  inert?: boolean;
  /** The panel just opened: one accent light runs round the border once (none under reduced motion). */
  opening?: boolean;
  /** Attributes for the textarea itself; `class` adds to the frame's own. */
  inputAttrs?: Record<string, string | number | boolean | undefined>;
  /** The mic is live: the border turns the recording colour so nobody misses it. */
  listening?: boolean;
  /** The staged chips; each one's token in the text draws tinted behind it. */
  mentions?: readonly ContextChip[];
}

/** A token under the pointer: its chip and the drawn token to anchor a card on. */
export interface ComposerTokenHover {
  chipId: string;
  anchor: Element;
}

export interface AssistantComposerFrameEmits {
  (e: "update:modelValue", value: string): void;
  /** The pointer moved onto a drawn token, or off every token (`null`). */
  (e: "token-hover", token: ComposerTokenHover | null): void;
}

/** One line at rest, six as it grows, then the field scrolls (K4). */
export const MAX_ROWS = 6;

// OTextarea's bordered box is its only div child here, so the frame styles it from the root until the lib grows a frame variant.
const FRAME_CLASS = [
  "[&>div]:rounded-surface [&>div]:border-border-default [&>div]:gap-2 [&>div]:px-2.5 [&>div]:pt-3 [&>div]:pb-2.5",
  "[&>div]:ring-offset-0 [&>div]:motion-reduce:transition-none [&>div]:focus-within:border-input-border-focus [&>div]:focus-within:ring-1 [&>div]:focus-within:ring-focus-ring-accent",
].join(" ");

const INERT_CLASS = "[&>div]:bg-surface-subtle";

const LISTENING_CLASS =
  "[&>div]:border-status-error-text! [&>div]:ring-1 [&>div]:ring-status-error-text! [&>div]:focus-within:border-status-error-text! [&>div]:focus-within:ring-status-error-text!";

const FIELD_CLASS = "px-1.5! py-0! my-1! min-h-6 max-h-36! text-sm leading-6! basis-auto!";

// Must mirror FIELD_CLASS's box, font and scrolling, or the tokens drift off their text.
const UNDERLAY_CLASS =
  "pointer-events-none absolute inset-x-0 inset-y-1 overflow-y-auto px-1.5 py-0 text-sm leading-6 wrap-break-word whitespace-pre-wrap";

// With a token in the text the layer draws every character, so an icon can stand where the @ is.
const DRAWN_FIELD_CLASS =
  "text-transparent! caret-input-text selection:bg-assistant-primary/25 selection:text-transparent";
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";

import {
  ASSISTANT_MOTION,
  prefersReducedMotion,
} from "@/components/ai-assistant/common/assistantMotion";
import AssistantMentionText from "@/components/ai-assistant/context/AssistantMentionText.vue";
import { mentionRanges } from "@/components/ai-assistant/context/mentionTokens";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";

defineOptions({ inheritAttrs: false });

const props = withDefaults(defineProps<AssistantComposerFrameProps>(), {
  state: undefined,
  inert: false,
  opening: false,
  inputAttrs: () => ({}),
  listening: false,
  mentions: () => [],
});

const emit = defineEmits<AssistantComposerFrameEmits>();

defineSlots<{
  strip?: () => unknown;
  bar?: () => unknown;
}>();

// The utility also drops the sweep under reduced motion; skipping the class keeps the frame free of the pseudo-element.
const sweeping = computed(() => props.opening && !prefersReducedMotion());

const textbox = ref<InstanceType<typeof OTextarea> | null>(null);

const drawsText = computed(() => mentionRanges(props.modelValue, props.mentions).length > 0);

const fieldAttrs = computed(() => ({
  ...props.inputAttrs,
  class: [FIELD_CLASS, drawsText.value ? DRAWN_FIELD_CLASS : "", props.inputAttrs.class ?? ""]
    .filter(Boolean)
    .join(" "),
}));

const root = ref<HTMLElement | null>(null);
const underlay = ref<HTMLElement | null>(null);

// A div drops the empty line after a trailing newline that the textarea keeps; a space holds it.
const underlayText = computed(() =>
  props.modelValue.endsWith("\n") ? `${props.modelValue} ` : props.modelValue,
);

// The field is one line tall, so a tap on the box that is not a control lands in it; Tab reaches the field itself.
function focusFromFrame(event: MouseEvent): void {
  const control = (event.target as Element | null)?.closest("button, a, input, textarea, [role]");
  if (control && root.value?.contains(control)) return;
  textbox.value?.focus();
}

function tokenAnchor(chipId: string): Element | null {
  const tokens = underlay.value?.querySelectorAll<HTMLElement>("[data-mention-chip]") ?? [];
  return Array.from(tokens).find((token) => token.dataset.mentionChip === chipId) ?? null;
}

// The textarea covers the layer, so the pointer is matched against each drawn token's boxes.
let hovered: string | null = null;
function onPointerMove(event: PointerEvent): void {
  const tokens = underlay.value?.querySelectorAll<HTMLElement>("[data-mention-chip]") ?? [];
  const hit = Array.from(tokens).find((token) =>
    Array.from(token.getClientRects()).some(
      (box) =>
        event.clientX >= box.left &&
        event.clientX <= box.right &&
        event.clientY >= box.top &&
        event.clientY <= box.bottom,
    ),
  );
  const chipId = hit?.dataset.mentionChip ?? null;
  if (chipId === hovered) return;
  hovered = chipId;
  emit("token-hover", hit && chipId ? { chipId, anchor: hit } : null);
}

function onPointerLeave(): void {
  if (hovered === null) return;
  hovered = null;
  emit("token-hover", null);
}

function followScroll(): void {
  const field = textbox.value?.textarea;
  if (underlay.value && field) underlay.value.scrollTop = field.scrollTop;
}

// An edit re-renders the layer and may resize the field without a scroll event, so both settle first.
watch(
  () => [props.modelValue, props.mentions],
  () => void nextTick(followScroll),
  { flush: "post" },
);

onMounted(() => {
  root.value?.addEventListener("click", focusFromFrame);
  const field = textbox.value?.textarea;
  field?.addEventListener("scroll", followScroll);
  field?.addEventListener("pointermove", onPointerMove);
  field?.addEventListener("pointerleave", onPointerLeave);
});
onBeforeUnmount(() => {
  root.value?.removeEventListener("click", focusFromFrame);
  const field = textbox.value?.textarea;
  field?.removeEventListener("scroll", followScroll);
  field?.removeEventListener("pointermove", onPointerMove);
  field?.removeEventListener("pointerleave", onPointerLeave);
});

defineExpose({
  focus: (options?: FocusOptions) => textbox.value?.focus(options),
  tokenAnchor,
  get textarea(): HTMLTextAreaElement | null {
    return textbox.value?.textarea ?? null;
  },
});
</script>
