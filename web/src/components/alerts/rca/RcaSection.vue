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

<!-- One titled part of an analysis: a plain section, or with `boxed` the incident page's card. -->
<template>
  <section
    :aria-labelledby="headingId"
    class="flex flex-col"
    :class="{ 'rounded-default border-border-default bg-surface-base border': boxed && !flat }"
  >
    <div :class="boxed ? 'flex min-h-12 flex-wrap items-center gap-2 px-4 py-2.5' : headClass">
      <span
        v-if="boxed && icon"
        class="rounded-default grid size-7 shrink-0 place-items-center"
        :class="CHIP_CLASS[tone]"
        aria-hidden="true"
      >
        <OIcon :name="icon" size="sm" />
      </span>
      <h3
        :id="headingId"
        class="text-text-heading m-0 text-base"
        :class="boxed ? 'font-semibold' : 'font-bold'"
      >
        {{ title }}
      </h3>
      <slot name="head" />
    </div>
    <div v-if="boxed" class="flex flex-col px-4 pb-4"><slot /></div>
    <slot v-else />
  </section>
</template>

<script setup lang="ts">
import { useId } from "vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import type { I18nText } from "@/types/i18n";

withDefaults(
  defineProps<{
    title: I18nText;
    /** The incident page's card; without it the section reads as in the assistant. */
    boxed?: boolean;
    /** The card without its own frame, for one that sits inside another. */
    flat?: boolean;
    /** Shown in the card's head only. */
    icon?: IconName;
    tone?: "info" | "purple" | "warning";
    /** Layout of the head without `boxed`. */
    headClass?: string;
  }>(),
  {
    boxed: false,
    flat: false,
    icon: undefined,
    tone: "info",
    headClass: "mb-2.5 flex flex-wrap items-baseline gap-2",
  },
);

const CHIP_CLASS = {
  info: "bg-icon-chip-info-bg text-icon-chip-info-text",
  purple: "bg-icon-chip-purple-bg text-icon-chip-purple-text",
  warning: "bg-icon-chip-warning-bg text-icon-chip-warning-text",
} as const;

const headingId = useId();
</script>
