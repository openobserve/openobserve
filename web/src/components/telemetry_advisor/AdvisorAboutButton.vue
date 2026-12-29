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
  <OPopover v-model:open="open" side="top" :align="inline ? 'start' : 'end'" :aria-label="label">
    <template #trigger>
      <OButton
        :variant="inline ? 'ghost' : 'outline'"
        :size="inline ? 'icon-sm' : 'icon-toolbar'"
        icon-left="info-outline"
        :aria-label="label"
        :data-test="dataTest"
      >
        <OTooltip side="bottom" :content="label" />
      </OButton>
    </template>
    <div
      class="flex w-96 max-w-[calc(100vw-1.5rem)] flex-col gap-2 p-3 *:leading-normal"
      :data-test="`${dataTest}-text`"
    >
      <slot />
    </div>
  </OPopover>
</template>

<script setup lang="ts">
import { ref } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { I18nText } from "@/types/i18n";

defineProps<{
  label: I18nText;
  dataTest: string;
  /** Beside a section title instead of in a toolbar. */
  inline?: boolean;
}>();

const open = ref(false);
</script>
