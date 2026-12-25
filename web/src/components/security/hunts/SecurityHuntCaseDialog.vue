<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- A hunt's bookmarks become a case's evidence: a new case, or one already open. -->
<script setup lang="ts">
import { computed, watch } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped } from "@/types/i18n";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import OFormCheckboxGroup from "@/lib/forms/Checkbox/OFormCheckboxGroup.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import { toast } from "@/lib/feedback/Toast/useToast";
import analytics from "@/services/product_analytics";
import type { Bookmark, Hunt } from "@/services/securityHunts";
import { promoteHuntMutation } from "@/services/securityHunts.queries";
import { openCasesQuery } from "@/services/securityCases.queries";
import { securityTime } from "@/utils/security/time";
import {
  CASE_PRIORITIES,
  MAX_TITLE_CHARS,
  NEW_CASE,
} from "@/components/security/SecurityOpenCaseDialog.schema";
import {
  MAX_PROMOTED_BOOKMARKS,
  makeHuntCaseSchema,
  type HuntCaseValues,
} from "./SecurityHuntCaseDialog.schema";

const props = defineProps<{
  open: boolean;
  orgId: string;
  hunt: Hunt;
  bookmarks: Bookmark[];
}>();
const emit = defineEmits<{ "update:open": [open: boolean]; promoted: [caseId: string] }>();

const { t } = useI18nTyped();
const FORM_ID = "security-hunt-case-form";
const schema = makeHuntCaseSchema(t);

const openCases = useQuery(() => ({
  ...openCasesQuery(props.orgId),
  enabled: props.open && !!props.orgId,
}));
const targetOptions = computed(() => [
  { label: t("siem.hunts.promote.newCase"), value: NEW_CASE },
  ...(openCases.data.value ?? []).map((c) => ({
    label: raw(`${c.title || c.id} · ${c.severity}`),
    value: c.id,
  })),
]);
const priorityOptions = computed(() =>
  CASE_PRIORITIES.map((p) => ({ label: t(`siem.drawer.openCaseDialog.priority${p}`), value: p })),
);
const promote = useMutation(computed(() => promoteHuntMutation(props.orgId)));

const defaults = (): HuntCaseValues => ({
  target: NEW_CASE,
  title: String(t("siem.hunts.promote.defaultTitle", { name: props.hunt.name })).slice(
    0,
    MAX_TITLE_CHARS,
  ),
  priority: "P3",
  bookmarkIds: props.bookmarks.slice(0, MAX_PROMOTED_BOOKMARKS).map((b) => b.id),
  note: "",
});
const form = useOForm<HuntCaseValues>({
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
const joining = form.useStore((s: { values: HuntCaseValues }) => s.values.target !== NEW_CASE);

const bookmarkLabel = (b: Bookmark) =>
  raw([b.stream, securityTime(b.eventTs / 1000), b.note].filter(Boolean).join(" · "));

async function save(value: HuntCaseValues) {
  const parsed = schema.parse(value);
  const all = parsed.bookmarkIds.length === props.bookmarks.length;
  try {
    const created = await promote.mutateAsync({
      huntId: props.hunt.id,
      bookmarkIds: all ? undefined : parsed.bookmarkIds,
      ...(parsed.target === NEW_CASE
        ? { title: parsed.title, priority: parsed.priority }
        : { caseId: parsed.target }),
      note: parsed.note,
    });
    analytics.track("security_hunt_promoted_to_case", {
      bookmarks: parsed.bookmarkIds.length,
      joined: parsed.target !== NEW_CASE,
    });
    toast({ variant: "success", message: t("siem.hunts.toast.promoted") });
    emit("promoted", created?.id ?? parsed.target);
    emit("update:open", false);
  } catch (e) {
    const data = (e as { response?: { data?: { message?: string } } })?.response?.data;
    toast({ variant: "error", message: raw(data?.message) || t("siem.hunts.toast.promoteFailed") });
  }
}
</script>

<template>
  <ODialog
    :open="open"
    size="md"
    :title="t('siem.hunts.promote.title')"
    :sub-title="t('siem.hunts.promote.subtitle', { name: raw(hunt.name) })"
    :form-id="FORM_ID"
    :primary-button-label="
      joining ? t('siem.hunts.promote.addToCase') : t('siem.hunts.promote.openCase')
    "
    :secondary-button-label="t('siem.hunts.cancel')"
    :primary-button-disabled="!bookmarks.length"
    data-test="security-hunt-case-dialog"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <OForm v-if="open" :id="FORM_ID" :form="form" class="flex flex-col gap-5">
      <OFormSelect
        name="target"
        :label="t('siem.hunts.promote.target')"
        :options="targetOptions"
        :loading="openCases.isFetching.value"
        searchable
        data-test="security-hunt-case-target"
      />
      <template v-if="!joining">
        <OFormInput
          name="title"
          :label="t('siem.hunts.promote.caseTitle')"
          required
          data-test="security-hunt-case-title"
        />
        <OFormSelect
          name="priority"
          :label="t('siem.hunts.promote.priority')"
          :options="priorityOptions"
          data-test="security-hunt-case-priority"
        />
      </template>
      <div class="flex flex-col gap-2">
        <span class="text-text-label text-sm font-medium">{{
          t("siem.hunts.promote.bookmarks", { n: bookmarks.length }, bookmarks.length)
        }}</span>
        <OFormCheckboxGroup
          name="bookmarkIds"
          :aria-label="t('siem.hunts.promote.bookmarksAria')"
          data-test="security-hunt-case-bookmarks"
        >
          <div class="border-border-default rounded-default max-h-56 overflow-y-auto border p-2">
            <div class="flex flex-col gap-1.5">
              <OCheckbox
                v-for="b in bookmarks.slice(0, MAX_PROMOTED_BOOKMARKS)"
                :key="b.id"
                :value="b.id"
                :label="bookmarkLabel(b)"
                :data-test="`security-hunt-case-bookmark-${b.id}`"
              />
            </div>
          </div>
        </OFormCheckboxGroup>
      </div>
      <OFormTextarea
        name="note"
        :label="t('siem.hunts.promote.note')"
        :rows="3"
        data-test="security-hunt-case-note"
      />
    </OForm>
  </ODialog>
</template>
