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
  <StreamPicker
    ref="pickerRef"
    mode="single"
    chip
    :streams="streamOptions"
    :selected="selected"
    type="logs"
    :announcement="announcement"
    :search-debounce="150"
    stream-test-id="logs-drilldown-stream-select"
    @update:selected="onSelect"
    @open="pickerOpen = true"
    @close="onClose"
    @search="onSearch"
    @header-action="onHeaderAction"
  />
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import StreamPicker from "@/components/common/fieldPanel/StreamPicker.vue";
import type { StreamOption } from "@/components/common/fieldPanel/fieldPanel.types";
import { useStreamPickerOptions, type PickerStream } from "@/composables/useStreamPickerOptions";

const props = defineProps<{
  streams: readonly PickerStream[];
  modelValue: string | null;
}>();

const emit = defineEmits<{
  "update:modelValue": [stream: string];
}>();

const pickerRef = ref<InstanceType<typeof StreamPicker> | null>(null);
const pickerOpen = ref(false);
const pickerSearch = ref("");

const selected = computed<string[]>(() => (props.modelValue ? [props.modelValue] : []));

const { options, onHeaderAction, announcement } = useStreamPickerOptions({
  streams: () => props.streams,
  selected,
  open: pickerOpen,
  search: pickerSearch,
});

const streamOptions = computed<StreamOption[]>(() =>
  options.value.map((option) => ({ ...option, value: option.value ?? "" })),
);

// A debounced search can land after the popover closed and would stick until the next open.
const onSearch = (term: string) => {
  if (pickerOpen.value) pickerSearch.value = term;
};

const onClose = () => {
  pickerOpen.value = false;
  pickerSearch.value = "";
};

const onSelect = (names: string[]) => {
  const next = names[0];
  if (next && next !== props.modelValue) emit("update:modelValue", next);
};

const open = () => pickerRef.value?.focus();

defineExpose({ open });
</script>
