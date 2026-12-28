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
    :open="open"
    size="md"
    :title="
      isSecurityCase
        ? t('alerts.incidents.v8.header.caseTitle')
        : t('alerts.incidents.resolveConfirmTitle')
    "
    :primary-button-label="
      isSecurityCase ? t('alerts.incidents.rcaRun.fromCase.open') : t('alerts.incidents.resolve')
    "
    :primary-button-disabled="!isSecurityCase && !canResolve"
    :primary-button-loading="submitting"
    :secondary-button-label="t('common.cancel')"
    data-test="incident-resolve-dialog"
    @update:open="$emit('update:open', $event)"
    @click:primary="submit"
    @click:secondary="$emit('update:open', false)"
  >
    <p v-if="isSecurityCase" class="m-0 text-sm" data-test="incident-resolve-case">
      {{ t("alerts.incidents.v8.header.caseMessage") }}
    </p>
    <div v-else class="flex flex-col gap-3">
      <OnCallResolveCauseForm
        v-model:cause="cause"
        v-model:note="note"
        data-test-prefix="incident-resolve"
        :hint="t('alerts.incidents.v8.header.resolveCauseHint')"
      />
      <p
        v-if="noteTooLong"
        class="text-input-error-text m-0 text-xs"
        role="alert"
        data-test="incident-resolve-note-error"
      >
        {{ t("alerts.incidents.v8.header.noteTooLong", { max: MAX_RESOLVE_NOTE_CHARS }) }}
      </p>
      <OButton
        v-if="suggestedCause"
        class="self-start"
        variant="outline"
        size="sm"
        data-test="incident-resolve-use-ai-cause"
        @click="note = suggestedCause"
        >{{ t("alerts.incidents.v8.header.useAiCause") }}</OButton
      >
      <p class="text-text-secondary m-0 text-xs">
        {{ t("alerts.incidents.v8.header.resolveNote") }}
      </p>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import OnCallResolveCauseForm from "@/components/oncall/OnCallResolveCauseForm.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import type { IncidentResolution } from "@/services/incidents";
import type { ResolutionCause } from "@/ts/interfaces/oncall";
import { useI18nTyped } from "@/types/i18n";
import { MAX_RESOLVE_NOTE_CHARS } from "./incidentHeader";

const props = defineProps<{
  open: boolean;
  /** The AI's likely cause, offered as the note; see `suggestedResolveCause`. */
  suggestedCause?: string | null;
  /** The resolve is being saved: it can be sent only once. */
  submitting?: boolean;
  /** A security case closes with a verdict and a reason, which only its own page asks for. */
  isSecurityCase?: boolean;
}>();

const emit = defineEmits<{
  "update:open": [open: boolean];
  resolve: [resolution: IncidentResolution];
  /** Only for a security case: go to the page that closes it. */
  "open-case": [];
}>();

const { t } = useI18nTyped();

const cause = ref<ResolutionCause | "">("");
const note = ref("");
const noteTooLong = computed(() => [...note.value.trim()].length > MAX_RESOLVE_NOTE_CHARS);
const canResolve = computed(() => !!cause.value && !noteTooLong.value);

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) return;
    cause.value = "";
    note.value = "";
  },
);

const submit = () => {
  if (props.isSecurityCase) {
    emit("open-case");
    return;
  }
  if (!cause.value || !canResolve.value || props.submitting) return;
  const text = note.value.trim();
  emit("resolve", { cause: cause.value, ...(text && { note: text }) });
};
</script>
