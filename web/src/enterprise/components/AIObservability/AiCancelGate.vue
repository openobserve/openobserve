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
  <!-- Unmounting the data region also stops any reads its panels still run. -->
  <OEmptyState
    v-if="cancelView?.cancelled.value"
    v-bind="$attrs"
    preset="page-cancelled"
    :size="size"
    :data-test="dataTest"
    @action="cancelView?.refresh()"
  />
  <!-- A data region that also owns the page's loads stays mounted, hidden. -->
  <div v-if="keepMounted" v-show="!cancelView?.cancelled.value" class="contents">
    <slot />
  </div>
  <slot v-else-if="!cancelView?.cancelled.value" />
</template>

<script setup lang="ts">
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useAiCancelViewState } from "@/enterprise/composables/useAiCancelView";

defineOptions({ inheritAttrs: false });

withDefaults(defineProps<{ dataTest: string; size?: "hero" | "block"; keepMounted?: boolean }>(), {
  size: "hero",
  keepMounted: false,
});

const cancelView = useAiCancelViewState();
</script>
