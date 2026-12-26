<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<script setup lang="ts">
import { useI18nTyped } from "@/types/i18n";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import { makeBulkHandoffSchema, type BulkHandoffValues } from "./SecurityCaseHandoffDialog.schema";

const props = defineProps<{
  open: boolean;
  count: number;
  /** Resolves true once the bulk assign was sent. */
  handOff: (note: string) => Promise<boolean>;
}>();
const emit = defineEmits<{ "update:open": [open: boolean] }>();

const { t } = useI18nTyped();
const FORM_ID = "security-case-bulk-handoff-form";
const schema = makeBulkHandoffSchema(t);
const defaults: BulkHandoffValues = { note: "" };

async function onSubmit(value: BulkHandoffValues) {
  if (await props.handOff(schema.parse(value).note)) emit("update:open", false);
}
</script>

<template>
  <ODialog
    :open="open"
    size="sm"
    :title="t('siem.queue.handoff.bulkTitle', { n: count }, count)"
    :sub-title="t('siem.queue.handoff.bulkHint')"
    :form-id="FORM_ID"
    :primary-button-label="t('siem.queue.handoff.submit')"
    :secondary-button-label="t('siem.cases.close.cancel')"
    data-test="security-case-bulk-handoff-dialog"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <OForm
      v-if="open"
      :id="FORM_ID"
      :schema="schema"
      :default-values="defaults"
      class="flex flex-col gap-5"
      @submit="onSubmit"
    >
      <OFormTextarea
        name="note"
        :label="t('siem.queue.handoff.note')"
        :placeholder="t('siem.queue.handoff.notePlaceholder')"
        :rows="3"
        data-test="security-case-bulk-handoff-note"
      />
    </OForm>
  </ODialog>
</template>
