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
  <span :class="tone" data-test="running-queries-duration">{{ label }}</span>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { raw } from "@/types/i18n";
import { durationFormatter } from "@/utils/formatters";

const props = defineProps<{
  /** Elapsed seconds, or null when the span has not started. */
  seconds: number | null;
}>();

const tone = computed(() => (props.seconds == null ? "text-text-muted" : "tabular-nums"));
const label = computed(() => raw(props.seconds == null ? "—" : durationFormatter(props.seconds)));
</script>
