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
  <ul class="flex min-w-0 flex-col gap-[0.1rem]" data-test="failed-calls-list">
    <li
      v-for="call in shown"
      :key="call.spanId"
      class="flex min-w-0 items-baseline gap-1.5 text-xs leading-snug"
      :data-test="`failed-call-${call.spanId}`"
    >
      <OIcon name="close" size="xs" class="text-status-error-text flex-shrink-0 self-center" />
      <span class="text-status-error-text flex-shrink-0 font-mono font-semibold">{{
        call.name
      }}</span>
      <span
        class="min-w-0 truncate font-mono"
        :class="call.errorText ? 'text-text-secondary' : 'text-text-muted italic'"
        :title="call.errorText || undefined"
        >{{ call.errorText || t("traces.sessionDetail.noErrorText") }}</span
      >
    </li>
    <li v-if="more > 0" class="text-text-muted text-xs" data-test="failed-calls-more">
      {{ t("traces.sessionDetail.moreFailedCalls", { n: more }, more) }}
    </li>
  </ul>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useI18nTyped } from "@/types/i18n";
import OIcon from "@/lib/core/Icon/OIcon.vue";

export interface NamedFailedCall {
  spanId: string;
  name: string;
  errorText: string;
}

const props = defineProps<{
  calls: NamedFailedCall[];
  /** The failed-call count; above the calls shown it adds a "+N more" line. */
  total: number;
  max: number;
}>();

const { t } = useI18nTyped();

const shown = computed(() => props.calls.slice(0, props.max));
const more = computed(() => Math.max(0, props.total - shown.value.length));
</script>
