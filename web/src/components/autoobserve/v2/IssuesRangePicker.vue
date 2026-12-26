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
  <ODropdown align="end">
    <template #trigger>
      <OButton
        variant="outline"
        size="sm"
        icon-right="expand-more"
        data-test="autoobserve2-issues-range"
      >
        {{ t(ISSUES_RANGE_LABEL[modelValue]) }}
      </OButton>
    </template>
    <ODropdownItem
      v-for="option in ISSUES_RANGES"
      :key="option"
      role="menuitemradio"
      :aria-checked="option === modelValue"
      :data-test="`autoobserve2-issues-range-${option}`"
      @select="emit('update:modelValue', option)"
    >
      <span class="flex-1">{{ t(ISSUES_RANGE_LABEL[option]) }}</span>
      <template #icon-right>
        <OIcon
          name="check"
          size="sm"
          :class="option === modelValue ? 'text-text-heading' : 'invisible'"
        />
      </template>
    </ODropdownItem>
  </ODropdown>
</template>

<script setup lang="ts">
import { useI18nTyped, type I18nKey } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { ISSUES_RANGES, type IssuesRange } from "./autoobserveRoute";

const ISSUES_RANGE_LABEL: Record<IssuesRange, I18nKey> = {
  "7d": "autoobserve2.issuesPage.ranges.week",
  "30d": "autoobserve2.issuesPage.ranges.month",
  "90d": "autoobserve2.issuesPage.ranges.quarter",
};

defineProps<{ modelValue: IssuesRange }>();
const emit = defineEmits<{ "update:modelValue": [value: IssuesRange] }>();

const { t } = useI18nTyped();
</script>
