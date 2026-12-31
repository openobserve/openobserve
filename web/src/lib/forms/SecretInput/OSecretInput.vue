<script setup lang="ts">
// Copyright 2026 OpenObserve Inc.

import { computed, nextTick, ref, useId, watch } from "vue";

import OButton from "@/lib/core/Button/OButton.vue";
import OInput from "@/lib/forms/Input/OInput.vue";

import { raw } from "@/types/i18n";

import type { SecretInputEmits, SecretInputProps } from "./OSecretInput.types";

const props = withDefaults(defineProps<SecretInputProps>(), {
  required: false,
  disabled: false,
  error: false,
  errorMessage: undefined,
  keepable: true,
  revealable: true,
  showLabel: undefined,
  hideLabel: undefined,
  placeholder: undefined,
  helpText: undefined,
});
const emit = defineEmits<SecretInputEmits>();

const id = useId();
const labelId = `${id}-label`;
const inputId = `${id}-input`;
const unchangedId = `${id}-unchanged`;
const willReplaceId = `${id}-will-replace`;
const unchangedErrorId = `${id}-unchanged-error`;

// A fixed mask, so neither the stored value nor its length reaches the DOM.
const MASK = raw("••••••••");

const input = ref<InstanceType<typeof OInput> | null>(null);
const replaceButton = ref<InstanceType<typeof OButton> | null>(null);
const revealed = ref(false);

// An empty replacement keeps the stored secret, so only a typed value will replace it.
const willReplace = computed(() => props.state === "replacing" && !!props.modelValue);

const describedBy = computed(() => {
  const ids: string[] = [];
  if (willReplace.value) ids.push(willReplaceId);
  if (props.error && props.errorMessage) ids.push(`${inputId}-error`);
  return ids.length ? ids.join(" ") : undefined;
});
const unchangedDescribedBy = computed(() =>
  props.error && props.errorMessage ? `${unchangedId} ${unchangedErrorId}` : unchangedId,
);

// A revealed value must not survive the field closing or reopening.
watch(
  () => props.state,
  () => {
    revealed.value = false;
  },
);

async function replace() {
  emit("update:state", "replacing");
  await nextTick();
  input.value?.focus();
}

async function keep() {
  emit("update:state", "unchanged");
  emit("update:modelValue", null);
  await nextTick();
  (replaceButton.value?.$el as HTMLElement | undefined)?.focus();
}

function onInput(value: string | number | null | undefined) {
  const text = value == null ? "" : String(value);
  emit("update:modelValue", text === "" && props.state === "replacing" ? null : text);
}

function onKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.isComposing) return;
  if (props.state !== "replacing" || !props.keepable) return;
  event.stopPropagation();
  void keep();
}
</script>

<template>
  <div :data-test="dataTest" :data-state="state" class="flex flex-col gap-1">
    <template v-if="state === 'unchanged'">
      <span
        :id="labelId"
        :class="[
          'text-compact leading-tight',
          disabled
            ? 'text-input-label-text-disabled font-normal'
            : 'text-input-label-text font-medium',
        ]"
        >{{ label }}</span
      >
      <span :id="unchangedId" class="sr-only">{{ unchangedLabel }}</span>
      <OInput
        :model-value="MASK"
        disabled
        :aria-labelledby="labelId"
        :aria-describedby="unchangedDescribedBy"
        :data-test="`${dataTest}-unchanged`"
        :input-attrs="{ class: 'tracking-widest' }"
      >
        <template #icon-right>
          <OButton
            ref="replaceButton"
            variant="ghost-primary"
            size="xs"
            :disabled="disabled"
            :aria-describedby="unchangedDescribedBy"
            :data-test="`${dataTest}-replace`"
            @click="replace"
            >{{ replaceLabel }}</OButton
          >
        </template>
      </OInput>
      <!-- A kept value can be refused, e.g. when it would go to a changed URL. -->
      <p
        v-if="error && errorMessage"
        :id="unchangedErrorId"
        role="alert"
        class="text-input-error-text text-xs leading-snug"
        :data-test="`${dataTest}-error`"
      >
        {{ errorMessage }}
      </p>
    </template>
    <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- only handles keys from the input inside -->
    <div v-else class="flex flex-col gap-1" @keydown="onKeydown">
      <OInput
        :id="inputId"
        ref="input"
        :model-value="modelValue ?? ''"
        :type="revealed ? 'text' : 'password'"
        :label="label"
        :required="required"
        :disabled="disabled"
        :error="error"
        :error-message="errorMessage"
        :placeholder="placeholder"
        :help-text="helpText"
        autocomplete="new-password"
        :data-test="`${dataTest}-input`"
        :input-attrs="{
          'aria-describedby': describedBy,
          spellcheck: 'false',
          autocapitalize: 'off',
          autocorrect: 'off',
        }"
        @update:model-value="onInput"
        @blur="emit('blur')"
      >
        <template v-if="revealable" #icon-right>
          <OButton
            variant="ghost"
            size="icon-sm"
            :icon-left="revealed ? 'visibility-off' : 'visibility'"
            :aria-label="revealed ? hideLabel : showLabel"
            :disabled="disabled"
            :data-test="`${dataTest}-visibility`"
            @click="revealed = !revealed"
          />
        </template>
      </OInput>
      <div
        v-if="state === 'replacing' && (willReplace || keepable)"
        class="flex flex-wrap items-center gap-3"
      >
        <span
          v-if="willReplace"
          :id="willReplaceId"
          class="text-input-hint text-xs leading-snug"
          :data-test="`${dataTest}-will-replace`"
          >{{ willReplaceLabel }}</span
        >
        <OButton
          v-if="keepable"
          variant="ghost-primary"
          size="xs"
          :disabled="disabled"
          :data-test="`${dataTest}-keep`"
          @click="keep"
          >{{ keepLabel }}</OButton
        >
      </div>
    </div>
  </div>
</template>
