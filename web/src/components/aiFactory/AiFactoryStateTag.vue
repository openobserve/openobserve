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
  A GPU state as a coloured chip. Colour comes from the shared state tokens, so
  light and dark follow the theme.
-->
<template>
  <span
    class="text-text-heading inline-flex items-center gap-1.5 text-xs"
    :data-test="`ai-factory-state-${state}`"
  >
    <span class="inline-block size-2 rounded-full" :style="{ background: stateColorVar(state) }" />
    {{ t(`aiFactory.states.${state}`) }}
  </span>
</template>

<script setup lang="ts">
import type { GpuState } from "@/services/ai_factory";
import { useI18nTyped } from "@/types/i18n";
import { stateColorVar } from "@/utils/aiFactory/format";

defineProps<{ state: GpuState }>();

const { t } = useI18nTyped();
</script>
