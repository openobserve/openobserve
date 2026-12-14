<script setup lang="ts">
import { DropdownMenuSeparator } from "reka-ui";
import type { DropdownSeparatorProps } from "./ODropdownSeparator.types";

const props = defineProps<DropdownSeparatorProps>();

// Compact totals 0.25rem so each line lands on the same device-pixel phase at
// fractional zoom; otherwise some lines snap to two device pixels and look darker.
const COMPACT_MARGIN = "my-[0.09375rem]";
</script>

<template>
  <DropdownMenuSeparator
    :class="['bg-dropdown-separator h-px', props.compact ? COMPACT_MARGIN : 'my-1']"
  />
</template>
