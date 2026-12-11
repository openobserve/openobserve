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

<script setup lang="ts">
import { useId } from "vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { I18nText } from "@/types/i18n";

defineProps<{
  title: I18nText;
  /** Shown beside the title while folded. */
  summary?: I18nText | null;
  open: boolean;
  /** Names the body, so a jump to a control inside can open it. */
  name: string;
  dataTest: string;
}>();

const emit = defineEmits<{ (e: "toggle"): void }>();
const bodyId = useId();
</script>

<!-- Folded by default; v-show keeps the slots steps teleport into mounted. -->
<template>
  <div class="border-border-default scroll-mt-12 border-t py-1.5" :data-test="dataTest">
    <button
      type="button"
      class="text-text-heading hover:bg-tabs-hover-bg rounded-default flex w-full min-w-0 items-center gap-1.5 py-1 text-start text-sm"
      :aria-expanded="open"
      :aria-controls="bodyId"
      :data-test="`${dataTest}-toggle`"
      @click="emit('toggle')"
    >
      <span class="shrink-0 font-semibold">{{ title }}</span>
      <OIcon :name="open ? 'expand-more' : 'chevron-right'" size="sm" class="shrink-0" />
      <span
        v-if="!open && summary"
        class="text-text-secondary ms-2 truncate text-xs"
        :data-test="`${dataTest}-summary`"
        >{{ summary }}</span
      >
    </button>
    <div v-show="open" :id="bodyId" class="flex flex-col" :data-optional-group-body="name">
      <slot />
    </div>
  </div>
</template>
