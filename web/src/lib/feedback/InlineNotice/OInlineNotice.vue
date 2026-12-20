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
import { computed } from "vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import type {
  InlineNoticeEmits,
  InlineNoticeProps,
  InlineNoticeSlots,
} from "./OInlineNotice.types";

const props = withDefaults(defineProps<InlineNoticeProps>(), {
  variant: "warning",
  wrap: false,
  actionLabel: undefined,
  dataTest: "inline-notice",
  actionDataTest: undefined,
});

const emit = defineEmits<InlineNoticeEmits>();
defineSlots<InlineNoticeSlots>();

const BUTTON_CLASS =
  "focus-visible:outline-focus-ring-accent rounded-default shrink-0 cursor-pointer font-medium whitespace-nowrap underline underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid";

const isError = computed(() => props.variant === "error");
</script>

<template>
  <span
    :role="isError ? 'alert' : 'status'"
    :class="[
      'rounded-default inline-flex max-w-full min-w-0 gap-1.5 px-2 text-xs',
      wrap ? 'min-h-6 items-start py-1' : 'h-6 items-center',
      isError
        ? 'bg-status-error-bg text-status-error-text'
        : 'bg-status-warning-bg text-status-warning-text',
    ]"
    :data-test="dataTest"
    :data-variant="variant"
  >
    <OIcon
      :name="isError ? 'error-outline' : 'warning-amber'"
      size="xs"
      :class="['shrink-0', wrap && 'mt-0.5']"
      aria-hidden="true"
    />
    <span v-if="wrap" class="min-w-0 wrap-anywhere">{{ text }}</span>
    <OTruncatedText v-else class="min-w-0">{{ text }}</OTruncatedText>
    <slot name="action" :button-class="BUTTON_CLASS">
      <button
        v-if="actionLabel"
        type="button"
        :class="BUTTON_CLASS"
        :data-test="actionDataTest"
        @click="emit('action', $event)"
      >
        {{ actionLabel }}
      </button>
    </slot>
  </span>
</template>
