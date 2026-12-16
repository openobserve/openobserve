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

<!-- The Cancel rule for an AI view that has no AiPageShell (useAiCancelView). -->
<template>
  <slot :cancelled="cancelled" />
</template>

<script setup lang="ts">
import { provideAiCancelView } from "@/enterprise/composables/useAiCancelView";

const props = withDefaults(defineProps<{ isLoading: boolean; viewKey?: unknown }>(), {
  viewKey: undefined,
});

const emit = defineEmits<{ (e: "refresh"): void }>();

const { cancelled } = provideAiCancelView({
  isLoading: () => props.isLoading,
  viewKey: () => props.viewKey,
  refresh: () => emit("refresh"),
});
</script>
