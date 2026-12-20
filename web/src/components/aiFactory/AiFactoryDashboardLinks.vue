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
  Buttons from an entity to the dashboard tabs that show it. Each location
  already carries the shared scope and the dashboard's own variables.
-->
<template>
  <div
    v-if="items.length"
    class="flex flex-wrap items-center gap-2"
    data-test="ai-factory-dashboard-links"
  >
    <span class="text-text-secondary text-xs">{{ t("aiFactory.dashboardLinks.title") }}</span>
    <OButton
      v-for="item in items"
      :key="item.key"
      variant="outline"
      size="xs"
      :data-test="`ai-factory-dashboard-link-${item.key}`"
      @click="router.push(item.to)"
    >
      {{ t(item.label) }}
    </OButton>
  </div>
</template>

<script setup lang="ts">
import { useRouter } from "vue-router";

import OButton from "@/lib/core/Button/OButton.vue";
import { useI18nTyped, type I18nKey } from "@/types/i18n";
import type { AiFactoryDashboardLocation } from "@/utils/aiFactory/dashboards";

export interface AiFactoryDashboardLinkItem {
  key: string;
  label: I18nKey;
  to: AiFactoryDashboardLocation;
}

defineProps<{ items: AiFactoryDashboardLinkItem[] }>();

const { t } = useI18nTyped();
const router = useRouter();
</script>
