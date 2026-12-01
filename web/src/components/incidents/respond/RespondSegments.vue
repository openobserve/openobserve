<template>
  <OToggleGroup
    type="single"
    role="radiogroup"
    :aria-label="label"
    :model-value="modelValue"
    @update:model-value="select"
  >
    <OToggleGroupItem
      v-for="item in options"
      :key="item.value"
      :value="item.value"
      role="radio"
      :aria-checked="modelValue === item.value"
      :data-test="item.testId"
      size="xs"
      class="max-sm:min-h-11"
    >
      {{ item.label }}
    </OToggleGroupItem>
  </OToggleGroup>
</template>

<script setup lang="ts" generic="T extends string">
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";

const props = defineProps<{
  label: string;
  modelValue: T;
  options: readonly { value: T; label: string; testId?: string }[];
}>();
const emit = defineEmits<{ "update:modelValue": [value: T] }>();

function select(value: unknown) {
  const option = props.options.find((item) => item.value === value);
  if (option) emit("update:modelValue", option.value);
}
</script>
