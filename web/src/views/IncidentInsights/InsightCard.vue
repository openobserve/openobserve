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

<!-- One pane of the Insights page: its heading, then the content, a skeleton or why there is none. -->
<template>
  <OCard variant="glass" class="flex min-w-0 flex-col" :data-test="test">
    <OCardSection role="header" dense>
      <h2 class="text-text-heading min-w-0 text-sm font-semibold">{{ title }}</h2>
      <span class="ms-auto flex min-w-0 items-center gap-3 text-xs">
        <OTruncatedText v-if="caption" class="text-text-secondary" :data-test="`${test}-caption`">{{
          caption
        }}</OTruncatedText>
        <RouterLink
          v-if="link"
          :to="link.to"
          class="text-text-link focus-visible:outline-focus-ring-accent rounded-default inline-flex shrink-0 items-center gap-0.5 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-solid"
          :data-test="`${test}-link`"
        >
          {{ link.label }}
          <OIcon name="chevron-right" size="xs" class="rtl:rotate-180" />
        </RouterLink>
      </span>
    </OCardSection>
    <OCardSection role="body" dense>
      <div
        v-if="loading"
        class="flex flex-col gap-3 py-1"
        role="status"
        :aria-label="t('common.loading')"
        :data-test="`${test}-loading`"
      >
        <OSkeleton v-for="n in 4" :key="n" class="h-4 w-full" />
      </div>
      <p v-else-if="emptyText" class="text-text-secondary text-sm" :data-test="`${test}-empty`">
        {{ emptyText }}
      </p>
      <slot v-else />
    </OCardSection>
  </OCard>
</template>

<script setup lang="ts">
import type { RouteLocationRaw } from "vue-router";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";

defineProps<{
  title: I18nText;
  caption?: I18nText;
  link?: { to: RouteLocationRaw; label: I18nText };
  loading?: boolean;
  /** Shown in place of the content. */
  emptyText?: I18nText;
  /** The card's `data-test`, which its caption and link extend. */
  test: string;
}>();

defineSlots<{ default(): unknown }>();

const { t } = useI18nTyped();
</script>
