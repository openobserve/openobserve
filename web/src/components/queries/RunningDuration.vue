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
  <span :class="toneClass" data-test="running-queries-duration">{{ label }}</span>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { raw } from "@/types/i18n";
import { durationFormatter } from "@/utils/formatters";
import { ageTone, runningSeconds } from "./queryRows";

const props = defineProps<{
  /** Query creation time in microseconds. */
  createdAt: number;
  /** Current time in epoch ms, ticked by the page. */
  now: number;
}>();

const seconds = computed(() => runningSeconds(props.createdAt, props.now));
const label = computed(() => raw(durationFormatter(seconds.value)));

const toneClass = computed(() => {
  const tone = ageTone(seconds.value);
  if (tone === "error") return "text-status-error-text font-medium tabular-nums";
  if (tone === "warning") return "text-status-warning-text font-medium tabular-nums";
  return "tabular-nums";
});
</script>
