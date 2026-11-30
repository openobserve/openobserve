<template>
  <OBadge variant="purple-soft" size="sm" shape="rounded">
    <template #icon><AssistantSpark :size="16" class="size-3!" /></template>
    {{ label }}
  </OBadge>
</template>

<script setup lang="ts">
import AssistantSpark from "@/components/ai-assistant/common/AssistantSpark.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";

defineProps<{ label: string }>();
</script>
