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
  A fixed-height ECharts panel with an accessible name. Takes a ready option;
  the builders live in utils/aiFactory/charts.ts.
-->
<template>
  <div :style="{ height: `${height}px` }" :data-test="dataTest">
    <ChartRenderer :data="{ options }" :label="label" @click="(p: unknown) => emit('click', p)" />
  </div>
</template>

<script setup lang="ts">
import { defineAsyncComponent } from "vue";

import type { I18nText } from "@/types/i18n";

const ChartRenderer = defineAsyncComponent(
  () => import("@/components/dashboards/panels/ChartRenderer.vue"),
);

withDefaults(
  defineProps<{ options: object; label: I18nText; height?: number; dataTest?: string }>(),
  { height: 220, dataTest: undefined },
);

const emit = defineEmits<{ (e: "click", params: unknown): void }>();
</script>
