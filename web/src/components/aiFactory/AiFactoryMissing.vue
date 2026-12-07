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

<!--
  Says what is not measured and why, with a way to fix it. Money is never
  estimated: a missing rate card or SLA leaves the figure out and lands here.
-->
<template>
  <div
    v-if="codes.length"
    class="border-border-default bg-surface-subtle rounded-default flex flex-col gap-1 border px-3 py-2 text-sm"
    data-test="ai-factory-missing"
  >
    <div class="text-text-heading font-semibold">{{ t("aiFactory.missing.title") }}</div>
    <ul class="text-text-secondary list-disc ps-5">
      <li v-for="code in codes" :key="code" :data-test="`ai-factory-missing-${code}`">
        {{ describe(code) }}
      </li>
    </ul>
    <router-link
      v-if="!hideLink"
      class="text-accent self-start text-sm"
      :to="{ name: 'aiFactorySettings', query: scopeQuery(route.query) }"
      data-test="ai-factory-missing-settings"
    >
      {{ t("aiFactory.missing.settingsLink") }}
    </router-link>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useRoute } from "vue-router";

import { scopeQuery } from "@/composables/aiFactory/useAiFactoryScope";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";

const props = defineProps<{
  missing?: string[] | null;
  /** Hide the Settings link, on the Settings page itself. */
  hideLink?: boolean;
}>();

const KNOWN = [
  "site_meter",
  "cooling_meters",
  "site_readings",
  "cooling_readings",
  "energy_price",
  "rate_cards",
  "slas",
  "pue",
  "rollup",
  "rack_power",
  "rack_power_partial",
  "tap_meters",
  "host_reads",
  "tenants",
  "gpu_energy",
];

const { t } = useI18nTyped();
const route = useRoute();

const codes = computed(() => props.missing ?? []);

const describe = (code: string): I18nText =>
  KNOWN.includes(code)
    ? t(`aiFactory.missing.${code}`)
    : t("aiFactory.missing.unknown", { code: raw(code) });
</script>
