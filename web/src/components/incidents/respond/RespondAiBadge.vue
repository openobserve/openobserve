<template>
  <OBadge variant="purple-soft" size="sm" shape="rounded" icon="auto-awesome">{{ label }}</OBadge>
</template>

<script setup lang="ts">
import OBadge from "@/lib/core/Badge/OBadge.vue";

defineProps<{ label: string }>();
</script>
