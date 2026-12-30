<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- A bookmark keeps where the event is and a copy of the fields picked, so it outlives retention. -->
<script setup lang="ts">
import { computed, watch } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped } from "@/types/i18n";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import OFormCheckboxGroup from "@/lib/forms/Checkbox/OFormCheckboxGroup.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import { toast } from "@/lib/feedback/Toast/useToast";
import analytics from "@/services/product_analytics";
import { MAX_BOOKMARK_FIELDS } from "@/services/securityHunts";
import { addBookmarkMutation, huntsQuery } from "@/services/securityHunts.queries";
import {
  bookmarkFieldOrder,
  defaultBookmarkFields,
  eventIdOf,
  pickFields,
} from "@/utils/security/hunts";
import { makeBookmarkSchema, type BookmarkFormValues } from "./SecurityHuntBookmarkDialog.schema";

export interface BookmarkTarget {
  stream: string;
  /** The event's `_timestamp`, µs. */
  eventTs: number;
  fields: Record<string, unknown>;
}

const props = defineProps<{
  open: boolean;
  orgId: string;
  target: BookmarkTarget | null;
  /** The hunt Events has open; the bookmark goes there without asking. */
  huntId?: string | null;
}>();
const emit = defineEmits<{ "update:open": [open: boolean]; added: [huntId: string] }>();

const { t } = useI18nTyped();
const FORM_ID = "security-hunt-bookmark-form";
const schema = makeBookmarkSchema(t);

const hunts = useQuery(() => ({
  ...huntsQuery(props.orgId),
  enabled: props.open && !!props.orgId,
}));
const huntOptions = computed(() =>
  (hunts.data.value ?? [])
    .filter((h) => h.status !== "closed" || h.id === props.huntId)
    .map((h) => ({ label: raw(h.name), value: h.id })),
);
const activeHunt = computed(() =>
  props.huntId ? (hunts.data.value ?? []).find((h) => h.id === props.huntId) : undefined,
);
const add = useMutation(computed(() => addBookmarkMutation(props.orgId)));

const fieldNames = computed(() => bookmarkFieldOrder(props.target?.fields ?? {}));
const defaults = (): BookmarkFormValues => ({
  huntId: props.huntId ?? "",
  fields: defaultBookmarkFields(props.target?.fields ?? {}),
  note: "",
});
const form = useOForm<BookmarkFormValues>({
  defaultValues: defaults(),
  schema,
  onSubmit: async (value) => save(value),
});
watch(
  () => props.open,
  (isOpen, wasOpen) => {
    if (isOpen && !wasOpen) form.reset(defaults());
  },
);
const pickedCount = form.useStore(
  (s: { values: BookmarkFormValues }) => (s.values.fields ?? []).length,
);

const preview = (value: unknown) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text && text.length > 80 ? `${text.slice(0, 80)}…` : (text ?? "");
};

async function save(value: BookmarkFormValues) {
  const target = props.target;
  if (!target) return;
  const parsed = schema.parse(value);
  try {
    await add.mutateAsync({
      huntId: parsed.huntId,
      draft: {
        stream: target.stream,
        eventTs: target.eventTs,
        eventId: eventIdOf(target.fields),
        fields: pickFields(target.fields, parsed.fields),
        note: parsed.note,
      },
    });
    analytics.track("security_hunt_bookmark_added", { fields: parsed.fields.length });
    toast({ variant: "success", message: t("siem.hunts.toast.bookmarked") });
    emit("added", parsed.huntId);
    emit("update:open", false);
  } catch (e) {
    const data = (e as { response?: { data?: { message?: string } } })?.response?.data;
    toast({
      variant: "error",
      message: raw(data?.message) || t("siem.hunts.toast.bookmarkFailed"),
    });
  }
}
</script>

<template>
  <ODialog
    :open="open"
    size="md"
    :title="t('siem.hunts.bookmark.title')"
    :sub-title="
      target ? t('siem.hunts.bookmark.subtitle', { stream: raw(target.stream) }) : undefined
    "
    :form-id="FORM_ID"
    :primary-button-label="t('siem.hunts.bookmark.save')"
    :secondary-button-label="t('siem.hunts.cancel')"
    :primary-button-disabled="!target"
    data-test="security-hunt-bookmark-dialog"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <OForm v-if="open && target" :id="FORM_ID" :form="form" class="flex flex-col gap-5">
      <span
        v-if="huntId"
        class="text-text-secondary text-sm"
        data-test="security-hunt-bookmark-active"
        >{{ t("siem.hunts.bookmark.into", { name: raw(activeHunt?.name ?? huntId) }) }}</span
      >
      <OFormSelect
        v-else
        name="huntId"
        :label="t('siem.hunts.bookmark.hunt')"
        :placeholder="t('siem.hunts.bookmark.pickHunt')"
        :options="huntOptions"
        :loading="hunts.isFetching.value"
        searchable
        required
        data-test="security-hunt-bookmark-hunt"
      />
      <div class="flex flex-col gap-2">
        <span class="text-text-label text-sm font-medium">{{
          t("siem.hunts.bookmark.fields", { n: pickedCount, max: MAX_BOOKMARK_FIELDS })
        }}</span>
        <OFormCheckboxGroup
          name="fields"
          :aria-label="t('siem.hunts.bookmark.fieldsAria')"
          data-test="security-hunt-bookmark-fields"
        >
          <div class="border-border-default rounded-default max-h-64 overflow-y-auto border p-2">
            <div class="flex flex-col gap-1.5">
              <OCheckbox
                v-for="name in fieldNames"
                :key="name"
                :value="name"
                :label="raw(`${name}: ${preview(target.fields[name])}`)"
                :data-test="`security-hunt-bookmark-field-${name}`"
              />
            </div>
          </div>
        </OFormCheckboxGroup>
      </div>
      <OFormTextarea
        name="note"
        :label="t('siem.hunts.bookmark.note')"
        :placeholder="t('siem.hunts.bookmark.notePlaceholder')"
        :rows="3"
        data-test="security-hunt-bookmark-note"
      />
    </OForm>
  </ODialog>
</template>
