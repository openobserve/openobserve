<script setup lang="ts">
// Copyright 2026 OpenObserve Inc.

import type {
  TextareaProps,
  TextareaEmits,
  TextareaSlots,
  TextareaExposed,
} from "./OTextarea.types";
import {
  computed,
  h,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  useAttrs,
  useId,
  watch,
  type FunctionalComponent,
} from "vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { splitControlAttrs, warnIfUnlabelled } from "@/lib/forms/controlAttrs";
import { useLockedDisabled } from "@/composables/useFeatureLock";

// Forward the consumer's `data-test` from <OTextarea data-test="…"> onto the
// root wrapper so E2E selectors can scope to the specific field instance.
// (Same pattern as ODialog / OInput.)
defineOptions({ inheritAttrs: false });
const $attrs = useAttrs();
const parentDataTest = computed(() => $attrs["data-test"] as string | undefined);

// Forward tabindex to the real control; keep it off the wrapper (avoids a double tab-stop).
const inputTabindex = computed(() => $attrs["tabindex"] as number | string | undefined);
const split = computed(() => splitControlAttrs($attrs));
const wrapperAttrs = computed(() => split.value.wrapperAttrs);
const controlAttrs = computed(() => split.value.controlAttrs);

const props = withDefaults(defineProps<TextareaProps>(), {
  rows: 3,
  size: "md",
  disabled: false,
  readonly: false,
  autofocus: false,
  autogrow: false,
  fill: false,
});

const emit = defineEmits<TextareaEmits>();

defineSlots<TextareaSlots>();

const isDisabled = useLockedDisabled(() => props.disabled);

const _fallbackId = useId();
const textareaId = computed(() => props.id ?? _fallbackId);
const textareaRef = ref<HTMLTextAreaElement | null>(null);

defineExpose<TextareaExposed>({
  focus: (options?: FocusOptions) => textareaRef.value?.focus(options),
  get textarea() {
    return textareaRef.value;
  },
});

onMounted(() =>
  warnIfUnlabelled(
    "OTextarea",
    Boolean(
      props.label ||
      props.placeholder ||
      $attrs["aria-label"] ||
      $attrs["aria-labelledby"] ||
      props.inputAttrs?.["aria-label"] ||
      props.inputAttrs?.["aria-labelledby"],
    ),
    textareaId.value,
  ),
);

// ── Error state ────────────────────────────────────────────────────────────
// Error is only shown when `props.error` is true. A static `errorMessage`
// string alone must not surface the error — otherwise any field with a
// pre-bound error message renders the error on mount regardless of state.
const effectiveError = computed(() => {
  if (!props.error) return null;
  return props.errorMessage || " ";
});
const hasError = computed(() => !!effectiveError.value);

// ── Autogrow ───────────────────────────────────────────────────────────────
function resizeTextarea() {
  if (!props.autogrow) return;
  const el = textareaRef.value;
  if (!el) return;
  el.style.height = "auto";
  // A hidden field (a `v-show` panel) measures 0; leave it to `rows` until it is shown and edited.
  el.style.height = el.scrollHeight ? `${el.scrollHeight}px` : "";
}

// `maxRows` caps the grown height in CSS rather than in the resize handler:
// `lh` is one line box, and the `1rem` is this field's own `py-2`, which
// border-box sizing counts inside max-height. Overflow only becomes scrollable
// when a cap exists — an uncapped field keeps `hidden`, so sub-pixel rounding
// can never flash a scrollbar on the callsites that predate this prop.
const autogrowStyle = computed(() => {
  if (!props.autogrow) return undefined;
  const capped = !!props.maxRows && props.maxRows > 0;
  const floored = !!props.minRows && props.minRows > 0;
  return {
    overflow: capped ? "auto" : "hidden",
    maxHeight: capped ? `calc(${props.maxRows}lh + 1rem)` : undefined,
    minHeight: floored ? `calc(${props.minRows}lh + 1rem)` : undefined,
  };
});

// The mount-time height is only right for the mount-time width, so a field whose container settles later (a floating window) re-measures when its width changes.
let widthObserver: ResizeObserver | null = null;
let observedWidth = 0;

onMounted(() => {
  if (!props.autogrow) return;
  nextTick(resizeTextarea);
  const el = textareaRef.value;
  if (!el || typeof ResizeObserver === "undefined") return;
  observedWidth = el.clientWidth;
  widthObserver = new ResizeObserver(() => {
    if (el.clientWidth === observedWidth) return;
    observedWidth = el.clientWidth;
    resizeTextarea();
  });
  widthObserver.observe(el);
});

onBeforeUnmount(() => widthObserver?.disconnect());

watch(
  () => [props.modelValue, props.placeholder],
  () => {
    if (props.autogrow) nextTick(resizeTextarea);
  },
);

// ── Width ──────────────────────────────────────────────────────────────────
const fieldWidthClass = computed(() => {
  switch (props.width) {
    case "xs":
      return "w-field-width-xs";
    case "sm":
      return "w-field-width-sm";
    case "md":
      return "w-field-width-md";
    case "lg":
      return "w-field-width-lg";
    default:
      return "w-full";
  }
});

// An underlay needs a positioned box the textarea's size; a field without one keeps its markup as it was.
const UnderlayBox: FunctionalComponent<{ on: boolean; dataTest?: string }> = (box, { slots }) =>
  box.on
    ? h(
        "div",
        { class: "relative flex min-w-0 flex-auto", "data-test": box.dataTest },
        slots.default?.(),
      )
    : slots.default?.();
UnderlayBox.props = ["on", "dataTest"];

const charCount = computed(() => {
  if (!props.maxlength) return 0;
  return props.modelValue ? props.modelValue.length : 0;
});

const wrapperClasses = computed(() => [
  "flex items-stretch w-full rounded-default border transition-[color,background-color,border-color,box-shadow] duration-150",
  "ring-offset-1 ring-offset-surface-base",
  "bg-input-bg",
  /* Keep the red error border on focus (don't let the focus color override it);
     focus border color applies only when there's no error. See OInput.vue. */
  hasError.value
    ? "border-input-border-error"
    : "border-input-border hover:border-input-border-hover focus-within:border-input-border-focus",
  /* Same opacity+dashed treatment as OInput so disabled textareas are
     visually obvious vs enabled ones. */
  isDisabled.value
    ? "bg-input-disabled-bg border-input-disabled-border cursor-not-allowed border-dashed"
    : "",
]);
</script>

<template>
  <div
    v-bind="wrapperAttrs"
    :class="['flex flex-col gap-1', fieldWidthClass, fill && 'h-full min-h-0']"
  >
    <!-- Label -->
    <label
      v-if="label || $slots.tooltip"
      :for="textareaId"
      :class="[
        'o-input-label text-compact flex items-center gap-1 leading-tight',
        isDisabled
          ? 'text-input-label-text-disabled font-normal'
          : 'text-input-label-text font-medium',
      ]"
    >
      {{ label }}<span v-if="required" aria-hidden="true" class="select-none">*</span>
      <OIcon
        v-if="$slots.tooltip"
        name="info-outline"
        size="sm"
        :data-test="parentDataTest ? `${parentDataTest}-info` : undefined"
        class="cursor-help"
        ><slot name="tooltip"
      /></OIcon>
    </label>

    <!-- Textarea wrapper -->
    <div
      :class="[
        wrapperClasses,
        fill && 'min-h-0 flex-1',
        ($slots.header || $slots.footer) && 'flex-col',
      ]"
    >
      <slot name="header" />
      <UnderlayBox
        :on="!!$slots.underlay"
        :data-test="parentDataTest ? `${parentDataTest}-underlay` : undefined"
      >
        <slot name="underlay" />
        <textarea
          :id="textareaId"
          ref="textareaRef"
          :value="modelValue ?? ''"
          :name="name"
          :placeholder="placeholder"
          :disabled="isDisabled"
          :readonly="readonly"
          :autofocus="autofocus"
          :maxlength="maxlength"
          :rows="autogrow ? 1 : rows"
          :autocomplete="autocomplete"
          :tabindex="inputTabindex"
          :data-test="parentDataTest ? `${parentDataTest}-field` : undefined"
          v-bind="{ ...controlAttrs, ...inputAttrs }"
          :style="autogrowStyle"
          :class="[
            'min-w-0 flex-1 bg-transparent outline-none',
            'text-input-text',
            placeholderTone === 'strong'
              ? 'placeholder:text-text-secondary'
              : 'placeholder:text-input-placeholder',
            'disabled:cursor-not-allowed',
            'px-3 py-2 text-sm',
            fill ? 'h-full min-h-0 resize-none' : autogrow && maxRows ? 'min-h-0' : 'min-h-20',
            !fill && (autogrow ? 'resize-none' : 'resize-y'),
            $slots.underlay && 'relative',
          ]"
          @input="emit('update:modelValue', ($event.target as HTMLTextAreaElement).value)"
          @blur="emit('blur', $event)"
          @focus="emit('focus', $event)"
          @keydown="emit('keydown', $event)"
        />
      </UnderlayBox>
      <slot name="footer" />
    </div>

    <!-- Bottom row: helpText / error / counter -->
    <div
      v-if="effectiveError || helpText || maxlength"
      class="flex items-center justify-between gap-2"
    >
      <span
        v-if="effectiveError && effectiveError.trim()"
        :data-test="parentDataTest ? `${parentDataTest}-error` : undefined"
        class="text-input-error-text text-xs leading-none"
        role="alert"
      >
        {{ effectiveError }}
      </span>
      <span v-else-if="helpText" class="text-input-hint text-xs leading-none">
        {{ helpText }}
      </span>
      <span v-else class="flex-1" />

      <span
        v-if="maxlength"
        :class="[
          'shrink-0 text-xs leading-none tabular-nums',
          charCount > maxlength ? 'text-input-error-text' : 'text-input-hint',
        ]"
      >
        {{ charCount }}/{{ maxlength }}
      </span>
    </div>

    <slot name="append" />
  </div>
</template>
