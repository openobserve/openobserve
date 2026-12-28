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

<!-- What a run costs, and the yes it needs before it can start. -->
<template>
  <div
    data-test="rca-credit-consent"
    class="rounded-default border-border-default bg-surface-subtle flex flex-col gap-2 border p-3"
  >
    <p data-test="rca-guidance-cost" class="text-text-heading m-0 text-sm font-semibold">
      {{ t("alerts.incidents.rcaCreditCost", { cost: shown(cost) }, cost) }}
      <span
        v-if="remaining !== null"
        data-test="rca-credits-remaining"
        class="text-text-secondary text-xs font-normal"
      >
        ·
        {{ t("alerts.incidents.v8.analysis.creditsLeft", { count: shown(remaining) }, remaining) }}
      </span>
    </p>
    <OCheckbox
      v-model="consented"
      :label="t('alerts.incidents.v8.analysis.creditConsent')"
      data-test="rca-credit-consent-check"
    />
  </div>
</template>

<script setup lang="ts">
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import { getIntlLocale } from "@/locales";
import { useI18nTyped } from "@/types/i18n";

withDefaults(defineProps<{ cost: number; remaining?: number | null }>(), { remaining: null });

const consented = defineModel<boolean>({ required: true });

const { t } = useI18nTyped();
const shown = (value: number) => value.toLocaleString(getIntlLocale());
</script>
