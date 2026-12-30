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

<!-- One fact of the verdict: an icon, its label, its value and a quieter line under it. -->
<template>
  <div class="bg-surface-base flex min-w-0 flex-1 basis-52 items-start gap-3 px-4 py-3">
    <span
      class="rounded-default grid size-8 shrink-0 place-items-center"
      :class="CHIP_CLASS[tone]"
      aria-hidden="true"
    >
      <OIcon :name="icon" size="sm" />
    </span>
    <dl class="m-0 flex min-w-0 flex-1 flex-col gap-0.5">
      <dt class="text-text-secondary flex min-h-5 items-center gap-1 text-xs">
        {{ label }}
        <slot name="info" />
      </dt>
      <dd
        data-test="rca-fact-value"
        class="m-0 text-sm font-semibold break-words"
        :class="tone === 'error' ? 'text-status-error-text' : 'text-text-heading'"
      >
        <slot />
      </dd>
      <dd v-if="$slots.detail" class="text-text-secondary m-0 text-xs break-words">
        <slot name="detail" />
      </dd>
    </dl>
  </div>
</template>

<script setup lang="ts">
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import type { I18nText } from "@/types/i18n";

withDefaults(
  defineProps<{
    icon: IconName;
    label: I18nText;
    /** `error` also colours the value: this fact needs attention now. */
    tone?: "success" | "orange" | "error" | "purple" | "neutral";
  }>(),
  { tone: "neutral" },
);

const CHIP_CLASS = {
  success: "bg-icon-chip-success-bg text-icon-chip-success-text",
  orange: "bg-icon-chip-orange-bg text-icon-chip-orange-text",
  error: "bg-icon-chip-error-bg text-icon-chip-error-text",
  purple: "bg-icon-chip-purple-bg text-icon-chip-purple-text",
  neutral: "bg-surface-subtle text-text-secondary",
} as const;
</script>
