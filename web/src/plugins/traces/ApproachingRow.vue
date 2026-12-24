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

<!-- One row of a long list: cheap content until it comes near the viewport, then its full content. -->
<template>
  <div ref="rowRef">
    <slot :filled="filled" />
  </div>
</template>

<script setup lang="ts">
import { getCurrentInstance, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { ApproachingRows } from "@/composables/useFillOnApproach";

const props = defineProps<{
  rows: ApproachingRows;
  /** Full content without waiting: the rows the list opens on, and those the focus can enter it by. */
  eager?: boolean;
}>();

const rowRef = ref<HTMLElement | null>(null);
const filled = ref(props.eager);
const row = getCurrentInstance()!;

onMounted(() => {
  if (!filled.value && rowRef.value)
    props.rows.observe(rowRef.value, (now) => {
      filled.value = true;
      if (now) row.update();
    });
});
watch(
  () => props.eager,
  (eager) => {
    if (!eager || filled.value) return;
    filled.value = true;
    if (rowRef.value) props.rows.unobserve(rowRef.value);
  },
);
onBeforeUnmount(() => {
  if (rowRef.value) props.rows.unobserve(rowRef.value);
});
</script>
