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
  <ODialog
    v-model:open="dialogOpen"
    persistent
    size="md"
    :form-id="FORM_ID"
    :title="t('supportSessions.approveDialog.title')"
    :secondary-button-label="t('common.cancel')"
    :primary-button-label="t('supportSessions.approve')"
    primary-button-data-test="support-sessions-approve-confirm"
    data-test="support-sessions-approve-dialog"
    @click:secondary="dialogOpen = false"
  >
    <OForm :id="FORM_ID" :form="form" class="flex flex-col gap-4">
      <dl
        v-if="request"
        class="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-3.5 gap-y-2 text-sm max-md:grid-cols-[auto_minmax(0,1fr)]"
      >
        <dt class="text-text-secondary">{{ t("supportSessions.column.requestedBy") }}</dt>
        <dd class="text-text-heading break-words">{{ request.email }}</dd>
        <dt class="text-text-secondary">{{ t("supportSessions.column.organization") }}</dt>
        <dd class="text-text-heading break-words">{{ orgName }}</dd>
        <dt class="text-text-secondary">{{ t("supportSessions.column.reason") }}</dt>
        <dd class="text-text-heading break-words">{{ request.reason }}</dd>
        <dt class="text-text-secondary">{{ t("supportSessions.approveDialog.sent") }}</dt>
        <dd class="text-text-heading">
          {{
            t("supportSessions.approveDialog.sentValue", {
              sent: clock(request.expires_at - PENDING_US),
              time: clock(request.expires_at),
            })
          }}
        </dd>
      </dl>
      <div class="flex flex-col gap-1.5">
        <OText :id="hoursLabelId" variant="label">
          {{ t("supportSessions.approveDialog.hours") }}
          <span class="text-text-body"> *</span>
        </OText>
        <div class="flex items-center gap-2.5 max-md:flex-wrap">
          <OFormToggleGroup
            name="choice"
            :aria-labelledby="hoursLabelId"
            data-test="support-sessions-approve-hours"
          >
            <OToggleGroupItem v-for="h in HOUR_PRESETS" :key="h" :value="h" size="sm">
              {{ t("supportSessions.approveDialog.hoursOption", { hours: h }) }}
            </OToggleGroupItem>
            <OToggleGroupItem :value="CUSTOM_HOURS" size="sm">
              {{ t("supportSessions.approveDialog.custom") }}
            </OToggleGroupItem>
            <template #error />
          </OFormToggleGroup>
          <div class="w-30 max-md:empty:hidden">
            <OFormInput
              v-if="choice === CUSTOM_HOURS"
              name="custom"
              size="sm"
              inputmode="numeric"
              :aria-label="t('supportSessions.approveDialog.customHours')"
              :suffix="t('supportSessions.approveDialog.hoursUnit')"
              autofocus
              data-test="support-sessions-approve-custom"
            >
              <template #error />
            </OFormInput>
          </div>
        </div>
        <span
          class="text-xs"
          :class="showError ? 'text-input-error-text' : 'text-text-secondary'"
          data-test="support-sessions-approve-help"
        >
          {{ helpLine }}
        </span>
      </div>
      <OBanner variant="info" icon="info" :content="t('supportSessions.approveDialog.note')" />
    </OForm>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, useId, watch } from "vue";
import { useI18nTyped } from "@/types/i18n";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormToggleGroup from "@/lib/core/ToggleGroup/OFormToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import { useNow } from "@/composables/useNow";
import type { SupportRequest } from "@/services/support_sessions";
import { clockTime } from "@/utils/supportSession";
import {
  CUSTOM_HOURS,
  HOUR_PRESETS,
  makeApproveSchema,
  pickedHours,
  type ApproveForm,
} from "./SupportSessions.schema";

const FORM_ID = "support-sessions-approve-form";
// A waiting request lapses one hour after it is sent.
const PENDING_US = 3600 * 1_000_000;

const props = defineProps<{
  open: boolean;
  request: SupportRequest | null;
  orgName: string;
  /** Resolves true once approved; the dialog stays open on false. */
  submit: (_hours: number) => Promise<boolean>;
}>();

const emit = defineEmits<{
  (_e: "update:open", _value: boolean): void;
}>();

const { t, locale } = useI18nTyped();
const now = useNow();
const hoursLabelId = useId();

const dialogOpen = computed({
  get: () => props.open,
  set: (value: boolean) => emit("update:open", value),
});

const EMPTY: ApproveForm = { choice: "", custom: "" };

const form = useOForm<ApproveForm>({
  defaultValues: EMPTY,
  schema: makeApproveSchema(t),
  onSubmit: async (value) => {
    const hours = pickedHours(value.choice, value.custom);
    if (hours !== null && (await props.submit(hours))) emit("update:open", false);
  },
});

const choice = form.useStore((s) => s.values.choice);
const custom = form.useStore((s) => s.values.custom);
const attempts = form.useStore((s) => s.submissionAttempts);

const hours = computed(() => pickedHours(choice.value, custom.value));
const showError = computed(() => attempts.value > 0 && hours.value === null);

const clock = (us: number) => clockTime(us, now.value, locale.value);

// The end time follows the pick; approval starts the clock.
const helpLine = computed(() => {
  if (showError.value) return t("supportSessions.approveDialog.hoursInvalid");
  if (hours.value === null) return t("supportSessions.approveDialog.help");
  const ends = (now.value + hours.value * 3_600_000) * 1000;
  return t("supportSessions.approveDialog.helpEnds", { time: clock(ends) });
});

watch(
  () => props.open,
  (visible) => {
    if (visible) form.reset(EMPTY);
  },
);
</script>
