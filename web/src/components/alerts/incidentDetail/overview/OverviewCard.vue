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

<!-- The look every Overview card shares: a tinted title bar with an optional note and link. -->
<template>
  <OCard variant="glass" class="@container min-w-0 shrink-0">
    <OCardSection
      role="header"
      dense
      class="bg-surface-subtle border-border-default min-h-9 items-start! border-b py-1!"
    >
      <div class="flex min-h-7 min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 py-0.5">
        <h2 class="text-text-heading text-sm font-semibold">{{ title }}</h2>
        <slot name="title-extra" />
        <span
          v-if="note"
          class="text-text-secondary min-w-0 text-xs"
          data-test="incident-overview-card-note"
          >{{ note }}</span
        >
      </div>
      <OButton
        v-if="link"
        variant="ghost-primary"
        size="xs"
        icon-right="chevron-right"
        class="shrink-0"
        data-test="incident-overview-card-link"
        @click="$emit('link')"
        >{{ link }}</OButton
      >
    </OCardSection>
    <OCardSection role="body" dense class="pt-3!"><slot /></OCardSection>
  </OCard>
</template>

<script setup lang="ts">
import OButton from "@/lib/core/Button/OButton.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import type { I18nText } from "@/types/i18n";

defineProps<{
  title: I18nText;
  note?: I18nText;
  /** The words of the link at the end of the title bar; without them there is none. */
  link?: I18nText;
}>();

defineEmits<{ link: [] }>();
</script>
