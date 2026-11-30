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
    :data-working="working && !muted ? '' : undefined"
    :data-glow="glow && !muted ? '' : undefined"
    :class="['inline-flex shrink-0', SIZES[size], muted ? 'text-text-muted' : '']"
  >
    <svg
      v-if="muted"
      viewBox="0 0 24 24"
      fill="none"
      focusable="false"
      class="size-full overflow-visible"
    >
      <path
        :d="TWIN_MAIN"
        fill="currentColor"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linejoin="round"
      />
      <path
        :d="TWIN_MINI"
        fill="currentColor"
        stroke="currentColor"
        stroke-width="1.1"
        stroke-linejoin="round"
      />
    </svg>
    <svg
      v-else
      viewBox="0 0 24 24"
      fill="none"
      focusable="false"
      :class="['size-full overflow-visible', working ? ASSISTANT_MOTION.glowThinking : '']"
    >
      <defs>
        <linearGradient
          :id="ids.paint"
          x1="7"
          y1="7"
          x2="21"
          y2="21"
          gradientUnits="userSpaceOnUse"
        >
          <stop
            v-for="(stop, i) in AURORA_STOPS"
            :key="stop.offset"
            :offset="stop.offset"
            class="assistant-aurora-stop"
            :style="{ stopColor: stop.color, '--assistant-aurora-index': i }"
          />
        </linearGradient>
        <linearGradient :id="ids.companion">
          <stop :style="{ stopColor: 'var(--color-assistant-companion)' }" />
        </linearGradient>
        <radialGradient :id="ids.core" cx="12.8" cy="12.8" r="5.6" gradientUnits="userSpaceOnUse">
          <stop offset="0" :style="{ stopColor: 'var(--color-assistant-core)' }" />
          <stop
            offset="0.45"
            :style="{ stopColor: 'var(--color-assistant-core)', stopOpacity: 0.45 }"
          />
          <stop offset="1" :style="{ stopColor: 'var(--color-white)', stopOpacity: 0 }" />
        </radialGradient>
        <template v-if="glow">
          <filter
            v-for="blur in BLURS"
            :id="ids[blur.id]"
            :key="blur.id"
            x="-120%"
            y="-120%"
            width="340%"
            height="340%"
            color-interpolation-filters="sRGB"
          >
            <feGaussianBlur :stdDeviation="blur.deviation" />
          </filter>
        </template>
      </defs>
      <g
        v-if="glow"
        class="assistant-spark-bloom forced-colors:hidden"
        data-test="assistant-spark-bloom"
      >
        <g :filter="`url(#${ids.far})`" :style="{ opacity: 'var(--assistant-bloom-far)' }">
          <g transform="translate(12 12) scale(1.16) translate(-12 -12)">
            <path v-bind="mainPaint" :d="TWIN_MAIN" stroke-width="1.6" stroke-linejoin="round" />
            <path v-bind="miniPaint" :d="TWIN_MINI" stroke-width="1.1" stroke-linejoin="round" />
          </g>
        </g>
        <g :filter="`url(#${ids.near})`" :style="{ opacity: 'var(--assistant-bloom-near)' }">
          <path v-bind="mainPaint" :d="TWIN_MAIN" stroke-width="1.6" stroke-linejoin="round" />
          <path v-bind="miniPaint" :d="TWIN_MINI" stroke-width="1.1" stroke-linejoin="round" />
        </g>
      </g>
      <g class="assistant-spark-main">
        <path
          v-bind="mainPaint"
          :d="TWIN_MAIN"
          stroke-width="1.6"
          stroke-linejoin="round"
          class="forced-colors:fill-current forced-colors:stroke-current"
          data-test="assistant-spark-main"
        />
        <path
          :d="TWIN_MAIN"
          :fill="`url(#${ids.core})`"
          class="forced-colors:hidden"
          data-test="assistant-spark-core"
        />
      </g>
      <g class="assistant-spark-mini">
        <path
          v-bind="miniPaint"
          :d="TWIN_MINI"
          stroke-width="1.1"
          stroke-linejoin="round"
          class="forced-colors:fill-current forced-colors:stroke-current"
        />
      </g>
    </svg>
  </span>
</template>

<script lang="ts">
export type AssistantSparkSize = 16 | 20 | 24 | 32 | 40;

/** The Twin Spark: a main four-point star and its companion; useAiIcon and the icon glyph draw the same paths. */
export const TWIN_MAIN =
  "M13.6 4.2Q15.39 11.81 23 13.6Q15.39 15.39 13.6 23Q11.81 15.39 4.2 13.6Q11.81 11.81 13.6 4.2Z";
export const TWIN_MINI =
  "M5.1 1.2Q5.76 4.44 9 5.1Q5.76 5.76 5.1 9Q4.44 5.76 1.2 5.1Q4.44 4.44 5.1 1.2Z";

/** The five Aurora stops of the main star's gradient, in palette order. */
export const AURORA_STOPS = [
  { offset: "0", color: "var(--color-assistant-aurora-1)" },
  { offset: "0.32", color: "var(--color-assistant-aurora-2)" },
  { offset: "0.52", color: "var(--color-assistant-aurora-3)" },
  { offset: "0.76", color: "var(--color-assistant-aurora-4)" },
  { offset: "1", color: "var(--color-assistant-aurora-5)" },
] as const;

const SIZES: Record<AssistantSparkSize, string> = {
  16: "size-4",
  20: "size-5",
  24: "size-6",
  32: "size-8",
  40: "size-10",
};

// Below a few pixels of spread a bloom reads as anti-aliasing, so the far layer is wide and scaled up.
const BLURS = [
  { id: "near", deviation: 1.5 },
  { id: "far", deviation: 4.2 },
] as const;
</script>

<script setup lang="ts">
import { useId } from "vue";

import { ASSISTANT_MOTION } from "./assistantMotion";

withDefaults(
  defineProps<{
    size?: AssistantSparkSize;
    /** A turn is running: the same star breathes and its colours flow, still under reduced motion. */
    working?: boolean;
    /** Off or gated: one muted colour, no gradient, light or motion. */
    muted?: boolean;
    /** Outer bloom, for the launcher, panel header and empty state; inline buttons stay crisp. */
    glow?: boolean;
  }>(),
  { size: 20, working: false, muted: false, glow: false },
);

// Several sparks share a page, so each paint server needs its own id.
const uid = `assistant-spark-${useId()}`;
const ids = {
  paint: `${uid}-paint`,
  companion: `${uid}-companion`,
  core: `${uid}-core`,
  near: `${uid}-near`,
  far: `${uid}-far`,
};
const mainPaint = { fill: `url(#${ids.paint})`, stroke: `url(#${ids.paint})` };
const miniPaint = { fill: `url(#${ids.companion})`, stroke: `url(#${ids.companion})` };
</script>
