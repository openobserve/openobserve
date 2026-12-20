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
  <span
    aria-hidden="true"
    data-test="assistant-spark"
    :data-size="size"
    :data-tone="muted ? 'muted' : 'brand'"
    :data-working="working ? '' : undefined"
    :class="['inline-flex shrink-0', SIZES[size], muted ? 'text-text-muted' : '']"
  >
    <span
      v-if="working && !muted"
      data-test="assistant-spark-working"
      :class="['size-full', ASSISTANT_MOTION.sparkWorking]"
    />
    <template v-else-if="!muted">
      <img
        :src="iconLight"
        alt=""
        draggable="false"
        class="size-full dark:hidden"
        data-test="assistant-spark-logo"
      />
      <img :src="iconDark" alt="" draggable="false" class="hidden size-full dark:block" />
    </template>
    <svg v-else viewBox="0 0 24 24" fill="none" focusable="false" class="size-full">
      <path :d="SPARK_PATH" fill="currentColor" class="forced-colors:fill-current" />
    </svg>
  </span>
</template>

<script lang="ts">
export type AssistantSparkSize = 8 | 16 | 20 | 24 | 32 | 40;

/** The AI icon's sparkle; the working utility in tailwind.css masks with the same path. */
export const SPARK_PATH =
  "M12 2c-.78 5.16-4.84 9.22-10 10 5.16.78 9.22 4.84 10 10 .78-5.16 4.84-9.22 10-10-5.16-.78-9.22-4.84-10-10Z";

const SIZES: Record<AssistantSparkSize, string> = {
  8: "size-2",
  16: "size-4",
  20: "size-5",
  24: "size-6",
  32: "size-8",
  40: "size-10",
};
</script>

<script setup lang="ts">
import iconDark from "@/assets/images/common/ai_icon_dark.svg";
import iconLight from "@/assets/images/common/ai_icon_gradient.svg";

import { ASSISTANT_MOTION } from "./assistantMotion";

withDefaults(
  defineProps<{
    size?: AssistantSparkSize;
    /** A turn is running: the colours turn inside the star, still under reduced motion. */
    working?: boolean;
    /** Off or gated: one muted fill instead of the AI icon. */
    muted?: boolean;
  }>(),
  { size: 20, working: false, muted: false },
);
</script>
