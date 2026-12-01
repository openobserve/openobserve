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
  <ODropdown align="start" :content-class="contentClass">
    <template #trigger>
      <OButton
        data-test="rca-run-selector"
        variant="outline"
        :size="compact ? 'xs' : 'sm'"
        class="max-w-full min-w-0"
        :title="label"
      >
        <span
          v-if="live"
          class="bg-status-positive me-1.5 inline-block size-1.75 shrink-0 animate-pulse rounded-full motion-reduce:animate-none"
          aria-hidden="true"
        />
        <OIcon v-else name="history" size="sm" class="text-text-secondary me-1.5 shrink-0" />
        <span data-test="rca-run-selector-label" class="min-w-0 truncate">{{ label }}</span>
        <OIcon name="expand-more" size="sm" class="ms-1 shrink-0" />
      </OButton>
    </template>
    <slot />
  </ODropdown>
</template>

<script setup lang="ts">
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";

withDefaults(
  defineProps<{ label: string; live?: boolean; compact?: boolean; contentClass?: string }>(),
  {
    contentClass: "w-80",
  },
);
</script>
