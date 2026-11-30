<template>
  <div v-if="loading" class="flex flex-col gap-2 py-1" :class="skeletonClass" aria-busy="true">
    <OSkeleton class="h-4 w-4/5" />
    <OSkeleton class="h-4 w-3/5" />
  </div>
  <div v-else-if="error" class="text-compact flex flex-wrap items-center gap-1" role="status">
    <span>{{ t("alerts.incidents.v2.respond.loadFailedWithRetry") }}</span>
    <OButton variant="ghost" size="xs" @click="emit('retry')">
      {{ t("alerts.incidents.v2.respond.retry") }}
    </OButton>
  </div>
  <slot v-else />
</template>

<script setup lang="ts">
import OButton from "@/lib/core/Button/OButton.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { useI18nTyped } from "@/types/i18n";

defineProps<{ loading?: boolean; error?: boolean; skeletonClass?: string }>();
const emit = defineEmits<{ retry: [] }>();
const { t } = useI18nTyped();
</script>
