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

<!-- "Add to queue" as a submenu of an existing actions menu; the host owns the enqueue because the menu unmounts this on select. -->
<template>
  <ODropdownSub :text-value="label" :data-test="dataTest" @update:open="onOpen">
    <template #icon-left><OIcon name="library-add" size="sm" /></template>
    <template #trigger>{{ label }}</template>
    <div class="min-w-64 py-1">
      <AddToQueueMenuItems
        :scope="scope"
        :queues="queues"
        :loading="loading"
        :disabled="disabled"
        @select="(queue: LlmQueue) => emit('select', queue)"
      />
    </div>
  </ODropdownSub>
</template>

<script setup lang="ts">
import type { I18nText } from "@/types/i18n";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODropdownSub from "@/lib/overlay/Dropdown/ODropdownSub.vue";
import type { LlmQueue } from "@/services/llm-queues.service";
import AddToQueueMenuItems from "./AddToQueueMenuItems.vue";
import type { EnqueueTarget } from "./useEnqueueTarget";

defineOptions({ name: "AddToQueueSubmenu" });

withDefaults(
  defineProps<{
    scope: EnqueueTarget["scope"];
    queues: LlmQueue[];
    loading?: boolean;
    /** An add runs, so the next one must wait. */
    disabled?: boolean;
    label: I18nText;
    dataTest?: string;
  }>(),
  { loading: false, disabled: false, dataTest: undefined },
);

const emit = defineEmits<{
  (_e: "open"): void;
  (_e: "select", _queue: LlmQueue): void;
}>();

function onOpen(open: boolean) {
  if (open) emit("open");
}
</script>
