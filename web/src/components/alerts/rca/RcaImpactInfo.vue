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

<!-- The impact as the agent recorded it, behind an info button. -->
<template>
  <OPopover side="bottom" align="start" :aria-label="t('alerts.incidents.rcaLight.impactDetails')">
    <template #trigger>
      <OButton
        variant="ghost"
        size="icon-xs"
        icon-left="info-outline"
        data-test="rca-fact-impact-info"
        :aria-label="t('alerts.incidents.rcaLight.impactDetails')"
      />
    </template>
    <dl
      data-test="rca-fact-impact-why"
      class="text-compact m-0 grid w-96 max-w-[calc(100vw-1.5rem)] grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 p-3"
    >
      <template v-for="row in details" :key="row.label">
        <dt class="text-text-secondary">{{ row.label }}</dt>
        <dd class="text-text-body m-0">{{ row.text }}</dd>
      </template>
    </dl>
  </OPopover>
</template>

<script setup lang="ts">
import OButton from "@/lib/core/Button/OButton.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";

defineProps<{ details: { label: I18nText; text: string }[] }>();

const { t } = useI18nTyped();
</script>
