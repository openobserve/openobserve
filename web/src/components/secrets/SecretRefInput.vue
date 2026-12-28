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
  <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- only tracks the caret of the input inside -->
  <div
    ref="rootEl"
    class="relative min-w-0"
    :class="hasRefs ? HIDE_NATIVE_TEXT : ''"
    :data-test="`${dataTest}-ref`"
    @keyup="trackCaret"
    @click="trackCaret"
    @select="trackCaret"
    @focusin="trackCaret"
  >
    <OInput
      :model-value="modelValue"
      :type="masked && !hasRefs ? 'password' : 'text'"
      :label="label"
      :placeholder="placeholder"
      :required="required"
      :disabled="disabled"
      :error="error"
      :error-message="errorMessage"
      :help-text="uses ?? helpText"
      :name="name"
      :autocomplete="masked ? 'new-password' : 'off'"
      :input-attrs="{ spellcheck: false, 'aria-label': ariaLabel }"
      :data-test="dataTest"
      @update:model-value="onInput"
      @blur="(e: FocusEvent) => emit('blur', e)"
    >
      <template #icon-right>
        <slot name="action" />
        <SecretPicker
          v-if="!disabled"
          :destination-url="kind === 'url' ? modelValue : destinationUrl"
          :block="block"
          :suggested-name="suggestedName"
          :data-test="`${dataTest}-picker`"
          @pick="insertRef"
        />
      </template>
    </OInput>
    <div
      v-if="hasRefs"
      ref="mirrorEl"
      aria-hidden="true"
      :class="MIRROR_CLASSES"
      :style="mirrorVars"
      :data-test="`${dataTest}-mirror`"
    >
      <template v-for="(segment, i) in segments" :key="i">
        <span
          v-if="segment.ref"
          class="bg-surface-accent-hover text-accent-on-tint rounded-default"
          :data-test="`${dataTest}-token-${segment.ref}`"
          >{{ segment.text }}</span
        ><template v-else>{{ segment.text }}</template>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";

import OInput from "@/lib/forms/Input/OInput.vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import SecretPicker from "./SecretPicker.vue";
import {
  insertAt,
  refBlock,
  secretRef,
  splitRefs,
  urlRefHelp,
  usesText,
  type SecretSlotKind,
  type Selection,
} from "./secretRefs";
import { useKnownSecretNames } from "./useKnownSecretNames";

// The native text goes transparent while the mirror paints it, so caret, selection and undo stay native.
const HIDE_NATIVE_TEXT = "[&_input]:text-transparent [&_input]:caret-input-text";
const MIRROR_CLASSES = [
  "text-input-text pointer-events-none absolute overflow-hidden text-sm whitespace-pre",
  // eslint-disable-next-line local/no-hardcoded-px -- unit conversion of the input box measured in JS
  "top-[calc(var(--mirror-y,0)*1px)] left-[calc(var(--mirror-x,0)*1px)] w-[calc(var(--mirror-w,0)*1px)]",
  // eslint-disable-next-line local/no-hardcoded-px -- unit conversion of the input box measured in JS
  "h-[calc(var(--mirror-h,0)*1px)] ps-[calc(var(--mirror-ps,0)*1px)] leading-[calc(var(--mirror-h,0)*1px)]",
];

const props = withDefaults(
  defineProps<{
    modelValue: string;
    /** `url` allows refs only in the password, path or query values; `text` anywhere. */
    kind: SecretSlotKind;
    /** For a text slot, the URL the request goes to; a URL slot uses its own value. */
    destinationUrl?: string;
    skipTlsVerify?: boolean;
    /** Header names on the same request; a custom Host makes refs unsafe. */
    headerNames?: readonly string[];
    label?: I18nText;
    ariaLabel?: I18nText;
    placeholder?: I18nText;
    helpText?: I18nText;
    /** Renders as a password field until the value holds a ref, which is not a secret. */
    masked?: boolean;
    required?: boolean;
    disabled?: boolean;
    error?: boolean;
    errorMessage?: I18nText;
    name?: string;
    suggestedName?: string;
    dataTest: string;
  }>(),
  {
    destinationUrl: "",
    skipTlsVerify: false,
    headerNames: () => [],
    masked: false,
    suggestedName: "",
  },
);

const emit = defineEmits<{
  (_e: "update:modelValue", _value: string): void;
  (_e: "blur", _event: FocusEvent): void;
}>();

const { t } = useI18nTyped();
const rootEl = ref<HTMLElement | null>(null);
const mirrorEl = ref<HTMLElement | null>(null);
const selection = ref<Selection | null>(null);
const box = ref({ x: 0, y: 0, w: 0, h: 0, ps: 0 });

const segments = computed(() => splitRefs(props.modelValue ?? ""));
const hasRefs = computed(() => segments.value.some((s) => s.ref));
const mirrorVars = computed(() => ({
  "--mirror-x": box.value.x,
  "--mirror-y": box.value.y,
  "--mirror-w": box.value.w,
  "--mirror-h": box.value.h,
  "--mirror-ps": box.value.ps,
}));

const block = computed(() =>
  refBlock({
    kind: props.kind,
    url: props.kind === "url" ? props.modelValue : props.destinationUrl,
    caret: selection.value?.start,
    skipTlsVerify: props.skipTlsVerify,
    headerNames: props.headerNames,
  }),
);

const knownSecrets = useKnownSecretNames(() => props.modelValue ?? "");
const uses = computed(() =>
  props.kind === "url"
    ? urlRefHelp(t, props.modelValue ?? "", knownSecrets.value)
    : usesText(t, props.modelValue ?? "", knownSecrets.value),
);

const nativeInput = (): HTMLInputElement | null =>
  rootEl.value?.querySelector<HTMLInputElement>("input") ?? null;

function measure() {
  const input = nativeInput();
  const root = rootEl.value;
  if (!input || !root) return;
  const a = input.getBoundingClientRect();
  const b = root.getBoundingClientRect();
  box.value = {
    x: a.left - b.left,
    y: a.top - b.top,
    w: a.width,
    h: a.height,
    ps: parseFloat(getComputedStyle(input).paddingLeft) || 0,
  };
  syncScroll();
}

function syncScroll() {
  const input = nativeInput();
  if (input && mirrorEl.value) mirrorEl.value.scrollLeft = input.scrollLeft;
}

function trackCaret() {
  const input = nativeInput();
  if (!input || document.activeElement !== input) return;
  const start = input.selectionStart ?? input.value.length;
  selection.value = { start, end: input.selectionEnd ?? start };
  syncScroll();
}

function onInput(value: string | number) {
  emit("update:modelValue", String(value));
  void nextTick(trackCaret);
}

async function insertRef(name: string) {
  const value = props.modelValue ?? "";
  const at = selection.value ?? { start: value.length, end: value.length };
  const next = insertAt(value, at, secretRef(name));
  emit("update:modelValue", next.value);
  await nextTick();
  const input = nativeInput();
  input?.focus();
  input?.setSelectionRange(next.caret, next.caret);
  selection.value = { start: next.caret, end: next.caret };
  measure();
}

let observer: ResizeObserver | null = null;
onMounted(() => {
  measure();
  nativeInput()?.addEventListener("scroll", syncScroll);
  if (typeof ResizeObserver !== "undefined" && rootEl.value) {
    observer = new ResizeObserver(measure);
    observer.observe(rootEl.value);
  }
});
onBeforeUnmount(() => {
  nativeInput()?.removeEventListener("scroll", syncScroll);
  observer?.disconnect();
});
// The mirror mounts with the first ref and the help line can shift the box.
watch(hasRefs, () => void nextTick(measure));

defineExpose({ block, selection, insertRef });
</script>
