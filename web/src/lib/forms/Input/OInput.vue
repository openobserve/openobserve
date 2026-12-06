<script setup lang="ts">
// Copyright 2026 OpenObserve Inc.

import type { InputProps, InputEmits, InputSlots } from "./OInput.types";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { splitControlAttrs, warnIfUnlabelled } from "@/lib/forms/controlAttrs";
import { useI18nTyped } from "@/types/i18n";
import { useLockedDisabled } from "@/composables/useFeatureLock";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useAttrs, useId, watch } from "vue";
import type { Directive } from "vue";

const { t } = useI18nTyped();

// Forward the consumer's `data-test` from <OInput data-test="…"> onto the
// root wrapper so E2E selectors can scope to the specific field instance
// using the audit pattern: [data-test="<parent>"] [data-test="<parent>-info"].
// (Without inheritAttrs:false the data-test would still land on the root, but
// we need $attrs access to derive the tooltip icon's companion selector.)
defineOptions({ inheritAttrs: false });
const $attrs = useAttrs();
const parentDataTest = computed(() => $attrs["data-test"] as string | undefined);

// Without a label the icon is aria-hidden and unreachable by assistive tech; the tooltip's own content never gets a name otherwise.
const tooltipIconLabel = computed(() =>
  props.label
    ? t("components.input.moreInfoAbout", { field: props.label })
    : t("components.input.moreInfo"),
);

// Forward tabindex to the real control; keep it off the wrapper (avoids a double tab-stop).
const inputTabindex = computed(() => $attrs["tabindex"] as number | string | undefined);
const split = computed(() => splitControlAttrs($attrs, { forwardRole: true }));
const wrapperAttrs = computed(() => split.value.wrapperAttrs);
const controlAttrs = computed(() => split.value.controlAttrs);
// A placeholder vanishes once the user types, so an otherwise unlabelled field keeps it as its name.
const externallyLabelled = ref(false);
const fallbackName = computed(() =>
  props.label || externallyLabelled.value || $attrs["aria-label"] || $attrs["aria-labelledby"]
    ? undefined
    : props.placeholder || undefined,
);
onMounted(() => {
  externallyLabelled.value = Array.from(document.getElementsByTagName("label")).some(
    (label) => label.htmlFor === inputId.value,
  );
  warnIfUnlabelled(
    "OInput",
    Boolean(props.label || props.placeholder || $attrs["aria-label"] || $attrs["aria-labelledby"]),
    inputId.value,
  );
});

const props = withDefaults(defineProps<InputProps>(), {
  type: "text",
  size: "md",
  disabled: false,
  readonly: false,
  clearable: false,
  autofocus: false,
  autogrow: false,
  rows: 3,
  labelPosition: "outside",
});

const emit = defineEmits<InputEmits>();

defineSlots<InputSlots>();

const isDisabled = useLockedDisabled(() => props.disabled);

// useId() must be called at setup top-level — not inside computed — otherwise
// each re-evaluation produces a new id, breaking the <label :for> association.
const _fallbackId = useId();
const inputId = computed(() => props.id ?? _fallbackId);
const inputRef = ref<HTMLInputElement | HTMLTextAreaElement | null>(null);
const debounceTimer = ref<ReturnType<typeof setTimeout> | null>(null);
// A re-render while an emit waits would write the old model value over the typed text.
const pendingText = ref<string | null>(null);
const shownValue = computed(() => pendingText.value ?? String(props.modelValue ?? ""));

function handleBlur(event: FocusEvent) {
  // Flush any pending debounced emit immediately on blur so that tabbing away
  // or clicking Apply right after typing does not lose the typed value.
  if (debounceTimer.value) {
    clearTimeout(debounceTimer.value);
    debounceTimer.value = null;
    pendingText.value = null;
    const target = event.target as HTMLInputElement | HTMLTextAreaElement;
    const normalized = normalizeByModifiers(target.value);
    emit("update:modelValue", normalized);
  }
  emit("blur", event);
}

// ── Error state ────────────────────────────────────────────────────────────
// Error is only shown when `props.error` is true. A static `errorMessage`
// string alone must not surface the error — otherwise any field with a
// pre-bound error message renders the error on mount regardless of state.
const effectiveError = computed(() => {
  if (!props.error) return null;
  return props.errorMessage || " ";
});
const hasError = computed(() => !!effectiveError.value);

const errorId = computed(() => `${inputId.value}-error`);
const describedBy = computed(() => {
  const ids = String($attrs["aria-describedby"] ?? "")
    .split(/\s+/)
    .filter(Boolean);
  // An external error slot has no built-in message node to reference.
  if (effectiveError.value?.trim()) ids.push(errorId.value);
  return [...new Set(ids)].join(" ") || undefined;
});

const isTextarea = computed(() => props.type === "textarea");

// Vue mirrors even .prop value bindings into attributes; passwords need property-only writes.
const vPasswordValue: Directive<HTMLInputElement, string | undefined> = (el, { value }) => {
  if (value !== undefined && el.value !== value) el.value = value;
};

// ── Password reveal ────────────────────────────────────────────────────────
// The toggle swaps the RENDERED type only; `type` itself is untouched, so a
// revealed field still reports itself as a password to the form and to
// autocomplete. Resets whenever the field stops being a revealable password, so
// a type change can never leave a value exposed.
const revealed = ref(false);
const canReveal = computed(() => Boolean(props.revealable) && props.type === "password");
const effectiveType = computed(() => (canReveal.value && revealed.value ? "text" : props.type));
watch(canReveal, (allowed) => {
  if (!allowed) revealed.value = false;
});

// ── Width ──────────────────────────────────────────────────────────────────
const fieldWidthClass = computed(() => {
  // max-w-full caps the field at its container, so a long value grows the field instead of scrolling inside it.
  if (props.fitContent && !isTextarea.value) return "w-fit min-w-16 max-w-full";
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

const charCount = computed(() => {
  if (!props.maxlength) return 0;
  const val = props.modelValue;
  return val !== undefined && val !== null ? String(val).length : 0;
});

// All masks are digit-extracting formatters: non-digit characters are stripped.
// Only use `mask` on inputs that accept purely numeric content (times, dates).
function applyMask(raw: string): string {
  if (!props.mask) return raw;

  const digits = raw.replace(/\D/g, "");

  if (props.mask === "time") {
    const hh = digits.slice(0, 2);
    const mm = digits.slice(2, 4);
    return [hh, mm].filter(Boolean).join(":");
  }

  if (props.mask === "fulltime") {
    const hh = digits.slice(0, 2);
    const mm = digits.slice(2, 4);
    const ss = digits.slice(4, 6);
    return [hh, mm, ss].filter(Boolean).join(":");
  }

  if (props.mask === "DD-MM-YYYY") {
    const dd = digits.slice(0, 2);
    const mm = digits.slice(2, 4);
    const yyyy = digits.slice(4, 8);
    return [dd, mm, yyyy].filter(Boolean).join("-");
  }

  return raw;
}

function normalizeByModifiers(value: string): string | number {
  let normalized = value;

  if (props.modelModifiers?.trim) {
    normalized = normalized.trim();
  }

  if (props.modelModifiers?.number) {
    if (normalized === "") return "";
    const parsed = Number(normalized);
    return Number.isNaN(parsed) ? normalized : parsed;
  }

  return normalized;
}

function resizeTextarea() {
  if (!isTextarea.value || !props.autogrow) return;
  const el = inputRef.value;
  if (!el || !(el instanceof HTMLTextAreaElement)) return;
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight}px`;
}

function handleInput(event: Event) {
  const target = event.target as HTMLInputElement | HTMLTextAreaElement;
  let val = target.value;

  if (props.mask) {
    val = applyMask(val);
    if (val !== target.value) {
      target.value = val;
    }
  }

  const emitValue = () => {
    pendingText.value = null;
    const normalized = normalizeByModifiers(val);
    emit("update:modelValue", normalized);
  };

  if ((props.debounce ?? 0) > 0) {
    if (debounceTimer.value) clearTimeout(debounceTimer.value);
    pendingText.value = val;
    debounceTimer.value = setTimeout(emitValue, props.debounce);
    return;
  }

  emitValue();
  if (props.autogrow && isTextarea.value) {
    nextTick(resizeTextarea);
  }
}

function handleClear() {
  if (debounceTimer.value) clearTimeout(debounceTimer.value);
  pendingText.value = null;
  emit("update:modelValue", "");
  emit("clear");
  inputRef.value?.focus();
}

onBeforeUnmount(() => {
  if (debounceTimer.value) clearTimeout(debounceTimer.value);
});

onMounted(() => {
  if (props.autogrow && isTextarea.value) {
    nextTick(resizeTextarea);
  }
});

watch(
  () => props.modelValue,
  () => {
    if (props.autogrow && isTextarea.value) {
      nextTick(resizeTextarea);
    }
  },
);

/** Focus the underlying input/textarea programmatically. */
function focus() {
  inputRef.value?.focus();
}

defineExpose({ focus });

// ── Styles ─────────────────────────────────────────────────────────────────
// Height applied to the wrapper (so border is included in the box, matching
// OSelect); the inner input fills it via h-full. 34px control height per the
// design system.
const heightClasses: Record<NonNullable<InputProps["size"]>, string> = {
  xs: "h-7",
  sm: "h-[2.125rem]",
  md: "h-[2.125rem]",
};
const textSizeClasses: Record<NonNullable<InputProps["size"]>, string> = {
  xs: "text-xs",
  sm: "text-sm",
  md: "text-sm",
};

const wrapperClasses = computed(() => [
  "flex items-stretch w-full rounded-default border transition-[color,background-color,border-color,box-shadow] duration-150",
  "bg-input-bg",
  !isTextarea.value ? heightClasses[props.size ?? "md"] : "",
  /* Focus affordance = a 2px ring hugging the border, plus the focus border color.
     The normal ring is OPAQUE (--color-focus-ring-accent): at 25% alpha it measured
     1.38:1 against the 3:1 SC 1.4.11 floor. Only the ERROR ring stays translucent
     (/30) — there the red border already carries the state, and the ring is a tint
     behind it. On error, keep that red border on focus rather than letting the focus
     color override it, or the blue would hide the error while the field is focused. */
  hasError.value
    ? "border-input-border-error focus-within:ring-[0.125rem] focus-within:ring-input-border-error/30"
    : "border-input-border hover:border-input-border-hover focus-within:border-input-border-focus focus-within:ring-[0.125rem] focus-within:ring-focus-ring-accent",
  /* Disabled inputs get a muted bg + dashed border so they read as obviously
     inactive at a glance. */
  isDisabled.value
    ? "bg-input-disabled-bg border-input-disabled-border cursor-not-allowed border-dashed"
    : "",
  props.readonly ? "border-input-border bg-input-bg" : "",
  // Inside-label mode: wrapper is relative so the floating label can be absolutely placed
  props.labelPosition === "inside" && props.label && !isTextarea.value ? "relative" : "",
]);
</script>

<template>
  <div v-bind="wrapperAttrs" :class="['flex flex-col gap-1', fieldWidthClass]">
    <label
      v-if="(label || $slots.tooltip) && labelPosition !== 'inside'"
      :for="inputId"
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
        :label="tooltipIconLabel"
        :data-test="parentDataTest ? `${parentDataTest}-info` : undefined"
        class="cursor-help"
        ><slot name="tooltip"
      /></OIcon>
    </label>

    <!-- Input row -->
    <div :class="wrapperClasses">
      <!-- Inside label: floating mini-label at the top of the input border -->
      <label
        v-if="label && labelPosition === 'inside' && !isTextarea"
        :for="inputId"
        class="text-2xs text-text-secondary pointer-events-none absolute start-3 end-7 top-1 overflow-hidden leading-none font-medium text-ellipsis whitespace-nowrap select-none"
        >{{ label }}<span v-if="required" aria-hidden="true">&nbsp;*</span></label
      >

      <!-- Icon-left slot (inside border, left — matches OButton #icon-left pattern) -->
      <span
        v-if="$slots['icon-left']"
        class="text-input-addon-text flex shrink-0 items-center ps-2 select-none"
      >
        <slot name="icon-left" />
      </span>

      <!-- Prefix slot (inside border) -->
      <span
        v-if="$slots.prefix || prefix"
        class="text-input-addon-text flex shrink-0 items-center ps-3 text-sm select-none"
      >
        <slot name="prefix">{{ prefix }}</slot>
      </span>

      <!-- Textarea -->
      <textarea
        v-if="isTextarea"
        :id="inputId"
        ref="inputRef"
        :data-test="parentDataTest ? `${parentDataTest}-field` : undefined"
        :value="shownValue"
        :name="name"
        :placeholder="placeholder"
        :disabled="isDisabled"
        :readonly="readonly"
        :aria-required="required || undefined"
        :aria-invalid="hasError || undefined"
        :autofocus="autofocus"
        :maxlength="maxlength"
        :rows="autogrow ? 1 : rows"
        :autocomplete="autocomplete"
        :spellcheck="spellcheck"
        :tabindex="inputTabindex"
        :aria-label="fallbackName"
        v-bind="controlAttrs"
        :aria-describedby="describedBy"
        :style="autogrow ? { overflow: 'hidden' } : undefined"
        :class="[
          'min-w-0 flex-1 rounded-[inherit] bg-transparent outline-none',
          'text-input-text placeholder:text-input-placeholder',
          'disabled:text-input-disabled-text disabled:cursor-not-allowed',
          'py-2',
          $slots['icon-left'] || $slots.prefix || prefix ? 'ps-2' : 'ps-3',
          $slots['icon-right'] || $slots.suffix || suffix || clearable || canReveal
            ? 'pe-2'
            : 'pe-3',
          'text-sm',
          autogrow ? 'resize-none' : 'resize-y',
        ]"
        @input="handleInput"
        @blur="handleBlur"
        @focus="emit('focus', $event)"
        @keydown="emit('keydown', $event)"
        @keyup="emit('keyup', $event)"
        @keypress="emit('keypress', $event)"
        @paste="emit('paste', $event)"
      />

      <!-- Text/number/etc input -->
      <input
        v-else
        v-password-value="type === 'password' ? String(modelValue ?? '') : undefined"
        :id="inputId"
        ref="inputRef"
        :data-test="parentDataTest ? `${parentDataTest}-field` : undefined"
        :type="effectiveType"
        :name="name"
        :placeholder="placeholder"
        :disabled="isDisabled"
        :readonly="readonly"
        :aria-required="required || undefined"
        :autofocus="autofocus"
        :maxlength="maxlength"
        :min="min"
        :max="max"
        :step="step"
        :autocomplete="autocomplete"
        :spellcheck="spellcheck"
        :tabindex="inputTabindex"
        :aria-invalid="hasError || undefined"
        :aria-label="fallbackName"
        :class="[
          'min-w-0 rounded-[inherit] bg-transparent outline-none',
          fitContent ? 'field-sizing-content flex-auto' : 'flex-1',
          // A content-sized field has no room for spin buttons: they cover its text and catch a
          // triple-click, which then steps the value instead of selecting it.
          fitContent &&
            type === 'number' &&
            '[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none',
          'text-input-text placeholder:text-input-placeholder',
          'disabled:text-input-disabled-text disabled:cursor-not-allowed',
          'h-full',
          // Inside-label: push text down to leave room for the floating mini-label
          labelPosition === 'inside' && label
            ? 'pt-3 pb-0.5 text-xs font-semibold'
            : textSizeClasses[size ?? 'md'],
          $slots['icon-left'] || $slots.prefix || prefix ? 'ps-2' : 'ps-3',
          $slots['icon-right'] || $slots.suffix || suffix || clearable || canReveal
            ? 'pe-2'
            : 'pe-3',
        ]"
        v-bind="{
          ...(type === 'password' ? {} : { value: shownValue }),
          ...controlAttrs,
          'aria-describedby': describedBy,
          ...inputAttrs,
        }"
        @input="handleInput"
        @blur="handleBlur"
        @focus="emit('focus', $event)"
        @keydown="emit('keydown', $event)"
        @keyup="emit('keyup', $event)"
        @keypress="emit('keypress', $event)"
        @paste="emit('paste', $event)"
      />

      <!-- Reveal toggle. `tabindex="-1"` matches the clear button: it is a
           convenience, not a step in the form's tab order. -->
      <button
        v-if="canReveal"
        type="button"
        tabindex="-1"
        :aria-pressed="revealed"
        :aria-label="revealed ? t('components.input.hideValue') : t('components.input.showValue')"
        :data-test="parentDataTest ? `${parentDataTest}-reveal` : undefined"
        class="text-input-clear-btn hover:text-input-clear-btn-hover flex items-center pe-2 transition-colors"
        @click="revealed = !revealed"
      >
        <OIcon :name="revealed ? 'visibility-off' : 'visibility'" size="sm" />
      </button>

      <!-- Clear button -->
      <button
        v-if="clearable && modelValue !== '' && modelValue !== undefined && modelValue !== null"
        type="button"
        tabindex="-1"
        :aria-label="t('components.input.clear')"
        :data-test="parentDataTest ? `${parentDataTest}-clear` : undefined"
        class="text-input-clear-btn hover:text-input-clear-btn-hover flex items-center pe-2 transition-colors"
        @click="handleClear"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 16 16"
          fill="currentColor"
          class="size-3.5"
          aria-hidden="true"
        >
          <path
            d="M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.75.75 0 1 1 1.06 1.06L9.06 8l3.22 3.22a.75.75 0 1 1-1.06 1.06L8 9.06l-3.22 3.22a.75.75 0 0 1-1.06-1.06L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z"
          />
        </svg>
      </button>

      <!-- Suffix slot (inside border — text) -->
      <span
        v-if="$slots.suffix || suffix"
        class="text-input-addon-text flex shrink-0 items-center pe-3 text-sm select-none"
      >
        <slot name="suffix">{{ suffix }}</slot>
      </span>

      <!-- Icon-right slot (inside border, right — matches OButton #icon-right pattern) -->
      <span
        v-if="$slots['icon-right']"
        class="text-input-addon-text flex shrink-0 items-center pe-2 select-none"
      >
        <slot name="icon-right" />
      </span>
    </div>

    <!-- Bottom row: helpText / error / counter.
         `effectiveError` is " " when the field is invalid but its message is
         rendered elsewhere (OFormInput's #error slot). That carries no text, so
         it must not open this row — an empty row still costs the parent's gap-1
         and would grow the field on error, nudging anything aligned beside it. -->
    <div
      v-if="(effectiveError && effectiveError.trim()) || helpText || maxlength"
      class="flex items-center justify-between gap-2"
    >
      <span
        v-if="effectiveError && effectiveError.trim()"
        :id="errorId"
        :data-test="parentDataTest ? `${parentDataTest}-error` : undefined"
        :data-test-error-text="effectiveError"
        class="text-input-error-text text-xs leading-snug"
        role="alert"
      >
        {{ effectiveError }}
      </span>
      <span v-else-if="helpText" class="text-input-hint text-xs leading-snug">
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

    <!-- Append slot (outside border) -->
    <slot name="append" />
  </div>
</template>
