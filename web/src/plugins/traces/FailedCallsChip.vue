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
  <OTooltip hoverable side="bottom" align="start" max-width="32rem" @update:open="onOpen">
    <span
      class="rounded-default text-2xs bg-surface-subtle border-border-default text-text-secondary inline-flex shrink-0 items-center gap-1 border px-2 py-[0.18rem] leading-none whitespace-nowrap"
      tabindex="0"
      :aria-label="label"
      v-bind="$attrs"
    >
      <OIcon name="build" size="xs" />
      {{ count }}
    </span>
    <template #content>
      <div class="flex min-w-0 flex-col gap-1.5 py-0.5" data-test="failed-calls-card">
        <span class="text-xs font-semibold">{{ label }}</span>
        <span v-if="failed" class="text-xs">{{
          t("traces.sessionDetail.failedCallsLoadFailed")
        }}</span>
        <span v-else-if="!calls" class="text-xs">{{ t("common.loading") }}</span>
        <FailedCallsList v-else :calls="calls" :total="count" :max="8" />
      </div>
    </template>
  </OTooltip>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useI18nTyped } from "@/types/i18n";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import FailedCallsList, { type NamedFailedCall } from "./FailedCallsList.vue";

defineOptions({ inheritAttrs: false });

const props = defineProps<{
  count: number;
  /** The calls to list on hover; null until they are read. */
  calls: NamedFailedCall[] | null;
  failed?: boolean;
}>();

const emit = defineEmits<{
  /** The card opened before its calls were read. */
  load: [];
}>();

const { t } = useI18nTyped();

const label = computed(() => t("traces.sessionsList.failedCalls", { n: props.count }, props.count));

function onOpen(open: boolean) {
  if (open && !props.calls && !props.failed) emit("load");
}
</script>
