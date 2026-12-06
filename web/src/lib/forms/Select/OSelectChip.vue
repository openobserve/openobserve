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

<!-- The selected-value chip inside a select trigger: one definition, bordered like every badge. -->
<template>
  <OTruncatedText
    class="rounded-default border-select-item-selected-text/30 bg-select-item-selected-bg text-select-item-selected-text inline-block max-w-40 shrink-0 border px-2 py-0.5 text-xs leading-none"
  >
    <slot />
  </OTruncatedText>
</template>

<script setup lang="ts">
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";

defineSlots<{ default?: () => unknown }>();
</script>
