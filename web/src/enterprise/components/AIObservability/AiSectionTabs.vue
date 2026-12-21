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

<!-- A locked tab opens the enterprise features page. -->
<template>
  <OTabs
    v-if="ctx && hasTabs"
    :model-value="ctx.active.value"
    align="left"
    data-test="ai-section-tabs"
    @change="ctx.open"
  >
    <!-- Slot content, as in Alerts: a prop label turns semibold when active. -->
    <OTab
      v-for="tab in tabs"
      :key="tab.key"
      :name="tab.key"
      :data-test="tab.locked ? `${tab.dataTest}-locked` : tab.dataTest"
    >
      <OIcon :name="tab.icon" size="sm" class="shrink-0" />
      <span>{{ tab.label }}</span>
      <OTag
        v-if="!tab.locked && typeof tab.count === 'number'"
        type="countChip"
        value="neutral"
        :data-test="`${tab.dataTest}-count`"
      >
        {{ tab.count.toLocaleString() }}
      </OTag>
      <OIcon
        v-if="tab.locked"
        name="lock"
        size="xs"
        class="lock-chip shrink-0"
        aria-hidden="true"
      />
    </OTab>
  </OTabs>
</template>

<script setup lang="ts">
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import { useAiSectionTabs } from "./aiSectionTabs";

const { ctx, tabs, hasTabs } = useAiSectionTabs();
</script>
