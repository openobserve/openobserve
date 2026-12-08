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
  <div class="relative flex min-w-0 flex-col items-center" data-test="assistant-home-hero">
    <!-- Below z-0 in the host's stacking context, so the glows sit under the Ask box that follows the hero too -->
    <div
      aria-hidden="true"
      class="from-ai-accent/20 via-lang-vrl-text/6 pointer-events-none absolute -top-6 left-1/2 -z-1 h-80 w-[min(51.25rem,100%)] -translate-x-1/2 bg-radial via-45% to-transparent to-70% blur-3xl dark:opacity-70"
      data-test="assistant-home-hero-glow"
    />
    <div
      aria-hidden="true"
      class="from-ai-accent/25 pointer-events-none absolute top-6 left-1/2 -z-1 h-20 w-72 -translate-x-1/2 rounded-full bg-radial to-transparent to-70% blur-2xl max-md:top-2"
      data-test="assistant-home-hero-halo"
    />
    <div class="w-full min-w-0">
      <slot />
    </div>
    <!-- Both taglines share one cell, so switching agents keeps the taller one's height and nothing below moves -->
    <div class="grid max-w-152 px-2">
      <i18n-t
        v-for="line in lines"
        :key="line.keypath"
        :keypath="line.keypath"
        tag="p"
        :class="[
          'text-text-secondary col-start-1 row-start-1 text-center text-sm leading-6 max-md:text-xs max-md:leading-5',
          line.reserve && 'invisible',
        ]"
        :aria-hidden="line.reserve || undefined"
        :data-test="line.reserve ? 'assistant-home-tagline-reserve' : 'assistant-home-tagline'"
      >
        <template #product>
          <span
            class="bg-gradient-brand-ribbon bg-clip-text font-semibold text-transparent"
            data-test="assistant-home-tagline-product"
            >{{ line.product ?? t("brand.autobot") }}</span
          >
        </template>
        <template #sql>
          <code :class="[LANG_CHIP_CLASS, 'bg-lang-sql-bg text-lang-sql-text']">{{
            raw("SQL")
          }}</code>
        </template>
        <template #vrl>
          <code :class="[LANG_CHIP_CLASS, 'bg-lang-vrl-bg text-lang-vrl-text']">{{
            raw("VRL")
          }}</code>
        </template>
        <template #promql>
          <code :class="[LANG_CHIP_CLASS, 'bg-lang-promql-bg text-lang-promql-text']">{{
            raw("PromQL")
          }}</code>
        </template>
      </i18n-t>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";

import { raw, useI18nTyped, type I18nText } from "@/types/i18n";

const LANG_CHIP_CLASS = "rounded-default px-1.5 py-0.5 font-mono text-xs font-semibold";

interface Tagline {
  keypath: string;
  /** The agent named in the tagline's `{product}` slot; the main assistant when unset. */
  product?: I18nText;
}

const {
  keypath = "assistant.welcome.tagline",
  product,
  reserve,
} = defineProps<{
  keypath?: string;
  product?: I18nText;
  /** The tagline a switch can bring in; drawn hidden so the hero keeps one height. */
  reserve?: Tagline;
}>();

const lines = computed(() => [
  { keypath, product, reserve: false },
  ...(reserve ? [{ ...reserve, reserve: true }] : []),
]);

const { t } = useI18nTyped();
</script>
