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

<!-- The answer in one sentence: two lines, with Show more when it is longer. -->
<template>
  <div class="flex max-w-225 flex-col items-start gap-0.5">
    <component
      :is="large ? 'h2' : 'p'"
      ref="headlineEl"
      data-test="rca-verdict-headline"
      class="text-text-heading m-0 [text-wrap:pretty]"
      :class="[
        large ? 'text-xl leading-snug font-semibold' : 'text-base leading-normal',
        { 'line-clamp-2': !open },
      ]"
    >
      <RcaInlineText :text="text" />
    </component>
    <OButton
      v-if="clamped || open"
      data-test="rca-verdict-headline-toggle"
      variant="ghost-primary"
      size="xs"
      :aria-expanded="open"
      @click="open = !open"
    >
      {{ open ? t("alerts.incidents.rcaLight.showLess") : t("alerts.incidents.rcaLight.showMore") }}
    </OButton>
  </div>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import { useIsTruncated } from "@/lib/overlay/Tooltip/useIsTruncated";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import RcaInlineText from "./RcaInlineText.vue";

const props = withDefaults(
  defineProps<{
    text: I18nText;
    /** The incident page's heading, instead of body-sized text. */
    large?: boolean;
  }>(),
  { large: false },
);

const { t } = useI18nTyped();
const headlineEl = ref<HTMLElement | null>(null);
const open = ref(false);
// Re-measured on every resize, so a wider or narrower page shows "Show more" only when it clamps.
const { isTruncated: clamped, update: remeasure } = useIsTruncated(headlineEl, { clamp: true });
watch(
  () => props.text,
  async () => {
    open.value = false;
    await nextTick();
    remeasure();
  },
);
</script>
