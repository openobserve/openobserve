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

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { useI18nTyped } from "@/types/i18n";
import { formatCountdown } from "@/utils/ssoLink";
import { CODE_LENGTH, type SsoCodeState } from "./useSsoCode";

const props = defineProps<{
  code: SsoCodeState;
  inputId: string;
  /** The label is drawn by the page; the dialog names the field with this instead. */
  ariaLabel?: string;
  /** A sign-in starts again by signing in; the invite dialog accepts the invitation again. */
  signIn?: boolean;
}>();

const { t } = useI18nTyped();
const input = ref<HTMLInputElement | null>(null);
const focused = ref(false);
const allSelected = ref(false);

// One real input under the six boxes: one field for screen readers, paste and one-time-code fill.
const readonly = computed(() => props.code.locked || props.code.phase === "verifying");
const caret = computed(() => Math.min(props.code.digits.length, CODE_LENGTH - 1));

const boxClass = (index: number) => {
  const filled = index < props.code.digits.length;
  if (props.code.locked) {
    return "border-input-disabled-border bg-input-disabled-bg text-input-disabled-text";
  }
  const active = focused.value && (allSelected.value ? filled : index === caret.value);
  if (props.code.phase === "wrong") {
    return [
      "border-input-border-error bg-input-bg text-input-text",
      active ? "ring-input-border-error/30 ring-[0.125rem]" : "",
    ];
  }
  return active
    ? "border-input-border-focus ring-focus-ring-accent bg-input-bg text-input-text ring-[0.125rem]"
    : "border-input-border bg-input-bg text-input-text";
};

const status = computed(() => {
  switch (props.code.phase) {
    case "wrong":
      return { tone: "error", icon: "error-outline", text: t("login.ssoCode.wrong") };
    case "too_many_tries":
    case "expired":
      return { tone: "error", icon: "error-outline", text: t("login.ssoCode.expired") };
    case "restart":
      return {
        tone: "error",
        icon: "error-outline",
        text: props.signIn ? t("login.ssoCode.restart") : t("login.ssoCode.restartInvite"),
      };
    case "limited":
      return {
        tone: "warning",
        icon: "warning-amber",
        text: t("login.ssoCode.limited", { time: formatCountdown(props.code.resendIn) }),
      };
    case "resent":
      return { tone: "neutral", icon: "info-outline", text: t("login.ssoCode.resent") };
    default:
      return null;
  }
});

const toneClass: Record<string, string> = {
  error: "text-status-error-text",
  warning: "text-status-warning-text",
  neutral: "text-text-secondary",
};

const syncSelection = () => {
  const el = input.value;
  allSelected.value =
    !!el && el.value.length > 0 && el.selectionStart === 0 && el.selectionEnd === el.value.length;
};

const onInput = (event: Event) => {
  const el = event.target as HTMLInputElement;
  props.code.setDigits(el.value);
  el.value = props.code.digits;
  allSelected.value = false;
};

const focusInput = (select: boolean) => {
  const el = input.value;
  if (!el || readonly.value) return;
  el.focus();
  if (select) el.select();
  syncSelection();
};

watch(
  () => props.code.phase,
  async (phase) => {
    await nextTick();
    if (phase === "wrong") focusInput(true);
    else if (phase === "resent" || (phase === "idle" && !props.code.digits)) focusInput(false);
  },
);

onMounted(() => focusInput(false));
</script>

<template>
  <div class="flex flex-col gap-0">
    <div class="relative flex items-center gap-2" data-test="sso-code-boxes">
      <template v-for="index in CODE_LENGTH" :key="index">
        <span v-if="index === CODE_LENGTH / 2 + 1" class="w-2 shrink-0" aria-hidden="true" />
        <span
          aria-hidden="true"
          class="rounded-default flex h-12 min-w-0 flex-1 items-center justify-center border text-xl font-semibold"
          :class="boxClass(index - 1)"
          :data-test="`sso-code-box-${index}`"
          >{{ code.digits[index - 1] ?? "" }}</span
        >
      </template>
      <input
        :id="inputId"
        ref="input"
        :value="code.digits"
        :readonly="readonly"
        :disabled="code.locked"
        :aria-label="ariaLabel"
        :aria-invalid="code.phase === 'wrong'"
        type="text"
        inputmode="numeric"
        autocomplete="one-time-code"
        spellcheck="false"
        class="absolute inset-0 h-full w-full cursor-text bg-transparent text-transparent caret-transparent outline-none selection:bg-transparent disabled:cursor-not-allowed"
        data-test="sso-code-input"
        @input="onInput"
        @focus="focused = true"
        @blur="focused = false"
        @select="syncSelection"
        @keyup="syncSelection"
        @click="syncSelection"
        @keydown.enter.prevent="code.verify()"
      />
    </div>
    <!-- Two lines tall even when empty, so no message, long or short, moves the page. -->
    <div
      class="flex h-12 items-center gap-1.5 text-[0.8125rem] leading-[1.125rem]"
      role="status"
      data-test="sso-code-status"
    >
      <template v-if="status">
        <OIcon :name="status.icon" size="sm" class="shrink-0" :class="toneClass[status.tone]" />
        <span :class="toneClass[status.tone]">
          {{ status.text }}
          <button
            v-if="code.phase === 'expired'"
            type="button"
            class="text-accent cursor-pointer underline underline-offset-2"
            data-test="sso-code-send-new"
            @click="code.resend()"
          >
            {{ t("login.ssoCode.sendNew") }}
          </button>
        </span>
      </template>
    </div>
    <slot name="action" />
    <div class="flex h-8 items-center text-sm" data-test="sso-code-resend-row">
      <slot v-if="code.phase === 'restart'" name="restart" />
      <template v-else-if="code.phase !== 'expired'">
        <button
          v-if="code.canResend"
          type="button"
          class="text-accent cursor-pointer hover:underline"
          data-test="sso-code-resend"
          @click="code.resend()"
        >
          {{ t("login.ssoCode.resend") }}
        </button>
        <span v-else-if="code.phase !== 'success'" class="text-text-secondary">
          {{ t("login.ssoCode.resendIn", { time: formatCountdown(code.resendIn) }) }}
        </span>
      </template>
    </div>
  </div>
</template>
