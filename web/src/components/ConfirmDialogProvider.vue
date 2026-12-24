<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <ODialog
    v-if="currentDialog"
    v-model:open="currentDialog.open"
    data-test="confirm-dialog-provider"
    :size="currentDialog.warning?.length ? 'md' : 'sm'"
    :title="currentDialog.title"
    :primary-button-label="currentDialog.confirmLabel || t('common.ok')"
    :secondary-button-label="
      currentDialog.confirmOnly ? undefined : currentDialog.cancelLabel || t('common.cancel')
    "
    :persistent="currentDialog.confirmOnly || (currentDialog.persistent ?? true)"
    :show-close="!currentDialog.confirmOnly"
    :primary-button-variant="currentDialog.confirmVariant ?? 'primary'"
    :initial-focus="currentDialog.focusCancel ? 'secondary' : 'primary'"
    @click:primary="handleConfirm"
    @click:secondary="handleCancel"
    @update:open="handleUpdateOpen"
  >
    <i18n-t
      v-if="currentDialog.messageKeypath"
      :keypath="currentDialog.messageKeypath"
      tag="div"
      class="text-center"
    >
      <template #name>
        <span
          data-test="confirm-dialog-provider-name"
          class="text-text-heading font-semibold break-all"
          >{{ currentDialog.messageName }}</span
        >
      </template>
    </i18n-t>
    <div v-else-if="currentDialog.lines" class="flex flex-col gap-2">
      <div>{{ currentDialog.message }}</div>
      <ul :data-test="currentDialog.linesDataTest" class="flex list-disc flex-col gap-1.5 ps-5">
        <li v-for="line in currentDialog.lines" :key="line">{{ line }}</li>
      </ul>
    </div>
    <div v-else class="text-center">{{ currentDialog.message }}</div>
    <OBanner
      v-if="currentDialog.warning?.length"
      variant="warning"
      icon="warning"
      class="mt-4 text-start"
      data-test="confirm-dialog-provider-warning"
    >
      <div class="flex flex-col gap-1.5">
        <p v-for="line in currentDialog.warning" :key="line" class="m-0">{{ line }}</p>
      </div>
    </OBanner>
  </ODialog>
</template>

<script setup lang="ts">
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { useI18nTyped } from "@/types/i18n";

const { currentDialog, handleConfirm, handleCancel, handleUpdateOpen } = useConfirmDialog();

const { t } = useI18nTyped();
</script>
