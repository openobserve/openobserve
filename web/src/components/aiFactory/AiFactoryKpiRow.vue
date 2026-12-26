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
  The KPI row. Each tile keeps its unit beside the number, and a tile that is
  not measured shows a dash with the caption intact, so the label never gets
  cut by a long value.
-->
<template>
  <div
    class="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6 xl:@max-4xl/page:grid-cols-3"
    :aria-busy="loading"
    data-test="ai-factory-kpis"
  >
    <div
      v-for="item in items"
      :key="item.key"
      class="border-border-default bg-surface-base rounded-default flex flex-col gap-0.5 border px-3 py-2"
      :data-test="`ai-factory-kpi-${item.key}`"
    >
      <span class="text-text-secondary text-xs">{{ item.label }}</span>
      <span
        class="text-xl leading-tight font-semibold tabular-nums"
        :class="item.warn ? 'text-status-warning-text' : 'text-text-heading'"
        >{{ item.value }}</span
      >
      <span v-if="item.sub" class="text-text-secondary text-xs">{{ item.sub }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { I18nText } from "@/types/i18n";

export interface KpiItem {
  key: string;
  label: I18nText;
  value: string;
  sub?: I18nText;
  warn?: boolean;
}

withDefaults(defineProps<{ items: KpiItem[]; loading?: boolean }>(), { loading: false });
</script>
