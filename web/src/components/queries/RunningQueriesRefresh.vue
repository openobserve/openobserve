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
  <!-- OTable renders its column toggle just before this slot in one row; order-first puts the interval ahead of it. -->
  <div class="contents">
    <AutoRefreshInterval
      class="order-first"
      :model-value="interval"
      :is-compact="isMobile"
      hide-relative-note
      data-test="running-queries-auto-refresh"
      @update:model-value="$emit('update:interval', $event)"
    />
    <ORefreshButton
      layout="inline"
      variant="outline"
      :last-run-at="lastRunAt"
      :failed-at="failedAt"
      :loading="loading"
      shortcut-id="runningQueriesRefresh"
      data-test="running-queries-refresh-btn"
      @click="$emit('refresh')"
    />
  </div>
</template>

<script setup lang="ts">
import AutoRefreshInterval from "@/components/AutoRefreshInterval.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import useBreakpoint from "@/composables/useBreakpoint";

defineProps<{
  /** Auto-refresh interval in seconds; 0 is off. */
  interval: number;
  lastRunAt: number | null;
  failedAt: number | null;
  loading: boolean;
}>();

defineEmits<{
  "update:interval": [value: number];
  refresh: [];
}>();

const { isMobile } = useBreakpoint();
</script>
