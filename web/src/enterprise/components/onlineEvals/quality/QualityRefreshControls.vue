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

<!-- Quality's header age, picker slot and Refresh, inside the page's AiCancelView so all three follow its Cancel rule, as AiPageShell does. -->
<template>
  <ORefreshAge :last-run-at="shownRunAt" :loading="isLoading" data-test="quality-refresh-age" />
  <slot />
  <AiRefreshControls
    data-test="quality"
    size="header"
    shortcut-id="aiPageRefresh"
    :is-loading="isLoading"
    :last-run-at="lastRunAt"
    @refresh="emit('refresh')"
    @cancel="emit('cancel')"
  />
</template>

<script setup lang="ts">
import ORefreshAge from "@/lib/core/RefreshButton/ORefreshAge.vue";
import AiRefreshControls from "@/enterprise/components/AIObservability/AiRefreshControls.vue";
import { useAiCancelViewState, useShownRunAt } from "@/enterprise/composables/useAiCancelView";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { isInputFocused } from "@/utils/keyboardShortcuts";

const props = defineProps<{
  isLoading: boolean;
  lastRunAt: number | null;
}>();

const emit = defineEmits<{
  (e: "refresh"): void;
  (e: "cancel"): void;
}>();

const cancelView = useAiCancelViewState();
const { shownRunAt } = useShownRunAt(
  () => props.lastRunAt,
  () => props.isLoading,
  cancelView,
);

// R takes the button's path, so a Cancel after it keeps the scores on screen.
useShortcuts([
  {
    id: "aiPageRefresh",
    handler: () => {
      if (isInputFocused() || props.isLoading) return;
      if (cancelView) cancelView.refresh();
      else emit("refresh");
    },
  },
]);
</script>
