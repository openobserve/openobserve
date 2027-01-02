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

<!-- One fact with a coloured icon tile: its name, its value and what is under it. -->
<template>
  <div class="bg-surface-base flex min-w-0 items-start gap-3 p-3 @max-3xl:last:odd:col-span-full">
    <span
      class="rounded-default flex size-8 shrink-0 items-center justify-center"
      :class="TONES[tone]"
      aria-hidden="true"
    >
      <OIcon :name="icon" size="sm" />
    </span>
    <dl class="flex min-w-0 flex-1 flex-col items-start gap-1">
      <dt class="text-text-secondary text-xs">{{ label }}</dt>
      <slot />
    </dl>
  </div>
</template>

<script setup lang="ts">
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { I18nText } from "@/types/i18n";

const TONES = {
  teal: "bg-badge-teal-soft-bg text-badge-teal-soft-text",
  red: "bg-badge-error-soft-bg text-badge-error-soft-text",
  blue: "bg-status-info-bg text-status-info-text",
  purple: "bg-badge-purple-soft-bg text-badge-purple-soft-text",
};

defineProps<{ icon: IconName; tone: keyof typeof TONES; label: I18nText }>();
</script>
