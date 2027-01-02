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

<!-- How far back the trends of the Insights page look; open counts are always live. -->
<template>
  <ODropdown align="end">
    <template #trigger>
      <OButton variant="outline" size="sm-toolbar" data-test="incident-insights-range">
        <template #icon-left><OIcon name="schedule" size="sm" /></template>
        {{ t(RANGE_LABEL[modelValue]) }}
        <template #icon-right><OIcon name="expand-more" size="sm" /></template>
        <OTooltip :content="t('alerts.incidents.v8.insights.rangeHint')" />
      </OButton>
    </template>
    <ODropdownItem
      v-for="days in INSIGHT_RANGES"
      :key="days"
      role="menuitemradio"
      :aria-checked="days === modelValue"
      :data-test="`incident-insights-range-${days}`"
      @select="emit('update:modelValue', days)"
    >
      <span class="flex-1">{{ t(RANGE_LABEL[days]) }}</span>
      <template #icon-right>
        <OIcon
          name="check"
          size="sm"
          :class="days === modelValue ? 'text-text-heading' : 'invisible'"
        />
      </template>
    </ODropdownItem>
  </ODropdown>
</template>

<script setup lang="ts">
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { IncidentInsightsDays } from "@/services/incidentInsights";
import { useI18nTyped, type I18nKey } from "@/types/i18n";
import { INSIGHT_RANGES } from "./insightsModel";

defineProps<{ modelValue: IncidentInsightsDays }>();
const emit = defineEmits<{ "update:modelValue": [days: IncidentInsightsDays] }>();

const { t } = useI18nTyped();

const RANGE_LABEL: Record<IncidentInsightsDays, I18nKey> = {
  7: "alerts.incidents.v8.insights.range.days7",
  30: "alerts.incidents.v8.insights.range.days30",
  90: "alerts.incidents.v8.insights.range.days90",
};
</script>
