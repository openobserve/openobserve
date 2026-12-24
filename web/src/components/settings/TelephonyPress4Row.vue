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
  <span
    class="flex flex-wrap items-center justify-between gap-2 text-sm"
    data-field="telephony_press4"
    data-test="telephony-settings-press4"
    :data-available="available"
  >
    <span class="flex items-center gap-2">
      <OIcon
        :name="available ? 'check-circle' : 'info'"
        size="sm"
        :class="available ? 'text-status-positive' : 'text-text-secondary'"
        :label="available ? t('telephony.press4Available') : t('telephony.press4NotAvailable')"
      />
      <span class="text-text-body">{{ t("telephony.press4") }}</span>
    </span>
    <span v-if="available" class="text-text-secondary">{{ t("telephony.press4Keys") }}</span>
    <OText v-else variant="meta">{{ t("telephony.press4NotAvailableHint") }}</OText>
  </span>
</template>

<script setup lang="ts">
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import { useI18nTyped } from "@/types/i18n";

// Read-only: the callback URL that enables press 4 is operator configuration.
defineProps<{ available: boolean }>();

const { t } = useI18nTyped();
</script>
