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

<!-- Why the agent suggests to page, downgrade or suppress. -->
<template>
  <OPopover side="bottom" align="start" :aria-label="t('alerts.incidents.rcaLight.whySuggestion')">
    <template #trigger>
      <OButton
        variant="ghost"
        size="icon-xs"
        icon-left="info-outline"
        data-test="rca-verdict-page-info"
        :aria-label="t('alerts.incidents.rcaLight.whySuggestion')"
      />
    </template>
    <div
      data-test="rca-verdict-page-why"
      class="flex w-96 max-w-[calc(100vw-1.5rem)] flex-col gap-1.5 p-3"
    >
      <span class="text-text-heading text-sm font-semibold">
        {{ t("alerts.incidents.rcaLight.whySuggestionTitle", { action }) }}
      </span>
      <OText variant="meta">{{ reason }}</OText>
    </div>
  </OPopover>
</template>

<script setup lang="ts">
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";

defineProps<{ action: I18nText; reason: string }>();

const { t } = useI18nTyped();
</script>
