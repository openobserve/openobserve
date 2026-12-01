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
    open
    size="wide"
    :bottom-sheet="phone"
    :persistent="busy"
    :show-close="!busy"
    :title="
      t(
        confirming
          ? 'alerts.incidents.investigate.confirmCause'
          : 'alerts.incidents.investigate.wasThisTheCause',
      )
    "
    :data-test="confirming ? 'incident-confirm-cause-dialog' : 'run-feedback-dialog'"
    @update:open="!$event && emit('close')"
  >
    <div class="flex flex-col gap-4">
      <ORadioGroup
        v-if="!confirming"
        :label="t('alerts.incidents.investigate.wasThisTheCause')"
        :model-value="choice"
        :orientation="phone ? 'vertical' : 'horizontal'"
        :disabled="busy"
        class="grid! grid-cols-2 md:grid-cols-4"
        @update:model-value="selectVerdict"
      >
        <ORadio
          v-for="option in verdicts"
          :key="option"
          :value="option"
          :data-test="`run-feedback-verdict-${option}`"
          variant="card"
          size="sm"
        >
          <template #label>
            <span class="block font-semibold">
              {{ t(`alerts.incidents.investigate.verdict.${option}`) }}
            </span>
            <span class="text-text-secondary block text-xs font-normal">
              {{ t(`alerts.incidents.investigate.feedback.detail.${option}`) }}
            </span>
          </template>
        </ORadio>
      </ORadioGroup>

      <template v-if="confirming || correcting">
        <OTextarea
          v-model="draft"
          data-test="run-feedback-cause-text"
          :label="textLabel"
          :rows="3"
          :maxlength="1000"
          :disabled="busy"
          :required="confirming"
        />
        <div class="flex flex-col gap-1.5">
          <p class="text-text-heading text-compact">
            {{ t("alerts.incidents.investigate.feedback.causeClass") }}
          </p>
          <div class="flex flex-wrap items-center gap-2">
            <OToggleGroup
              type="single"
              role="radiogroup"
              :aria-label="t('alerts.incidents.investigate.feedback.causeClass')"
              :aria-required="confirming"
              :model-value="visibleClass"
              :disabled="busy"
              @update:model-value="selectClass"
            >
              <OToggleGroupItem
                v-for="option in causeClasses"
                :key="option"
                :value="option"
                :data-test="`run-feedback-class-${option}`"
                role="radio"
                :aria-checked="cause === option"
                :icon-left="cause === option ? 'check' : undefined"
                size="sm"
                class="max-sm:min-h-11"
              >
                {{ t(`alerts.incidents.resolve.cause.${option}`) }}
              </OToggleGroupItem>
            </OToggleGroup>
            <ODropdown>
              <template #trigger>
                <OButton
                  data-test="run-feedback-more-classes"
                  :variant="extraClass ? 'secondary' : 'outline'"
                  :disabled="busy"
                  :icon-left="extraClass ? 'check' : undefined"
                  icon-right="expand-more"
                  size="sm"
                  class="max-sm:min-h-11"
                >
                  {{
                    extraClass
                      ? t(`alerts.incidents.resolve.cause.${extraClass}`)
                      : t("alerts.incidents.investigate.feedback.more")
                  }}
                </OButton>
              </template>
              <ODropdownItem
                v-for="option in otherCauseClasses"
                :key="option"
                :text-value="t(`alerts.incidents.resolve.cause.${option}`)"
                :icon-left="cause === option ? 'check' : undefined"
                @select="selectClass(option)"
              >
                {{ t(`alerts.incidents.resolve.cause.${option}`) }}
              </ODropdownItem>
            </ODropdown>
          </div>
        </div>
      </template>

      <p v-if="error" role="alert" class="text-status-error-text text-compact">{{ error }}</p>
    </div>
    <template #footer>
      <div class="flex flex-wrap justify-end gap-2 max-sm:flex-col">
        <OButton
          variant="outline"
          size="sm-action"
          :disabled="busy"
          class="max-sm:min-h-11"
          @click="emit('close')"
        >
          {{ t("confirmDialog.cancel") }}
        </OButton>
        <OButton
          v-if="!confirming && correcting"
          data-test="run-feedback-save-and-rerun"
          variant="outline"
          size="sm-action"
          icon-left="replay"
          :loading="busy && rerunning"
          :disabled="busy || !canRerun || !cleanText"
          class="max-sm:min-h-11"
          @click="submit(true)"
        >
          {{ t("alerts.incidents.investigate.feedback.saveAndRerun") }}
        </OButton>
        <OButton
          :data-test="confirming ? 'incident-confirm-cause-save' : 'run-feedback-save'"
          variant="primary"
          size="sm-action"
          :loading="busy && !rerunning"
          :disabled="busy || !canSave"
          class="max-sm:min-h-11"
          @click="submit(false)"
        >
          {{
            confirming
              ? t("alerts.incidents.investigate.confirmCause")
              : t("alerts.incidents.investigate.feedback.save")
          }}
        </OButton>
      </div>
    </template>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import ORadioGroup from "@/lib/forms/Radio/ORadioGroup.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import type { IncidentCauseRequest, RcaRunVerdict } from "@/services/incidents";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { RESOLUTION_CAUSES, type ResolutionCause } from "@/ts/interfaces/oncall";

const props = defineProps<{
  mode: "feedback" | "confirm";
  verdict: RcaRunVerdict | null;
  causeClass?: ResolutionCause | null;
  text?: string | null;
  phone?: boolean;
  busy?: boolean;
  error?: I18nText;
  canRerun?: boolean;
}>();

const emit = defineEmits<{
  close: [];
  save: [
    feedback: {
      verdict: RcaRunVerdict;
      causeClass?: ResolutionCause;
      text?: string;
      rerun: boolean;
    },
  ];
  confirm: [cause: IncidentCauseRequest];
}>();

const { t } = useI18nTyped();
const verdicts: RcaRunVerdict[] = ["correct", "partly", "wrong", "cannot_tell"];
const causeClasses: ResolutionCause[] = [
  "config_change_or_deploy",
  "genuine_defect",
  "capacity_or_load",
];
const otherCauseClasses = RESOLUTION_CAUSES.filter((value) => !causeClasses.includes(value));

const choice = ref(props.verdict ?? undefined);
const cause = ref(props.causeClass ?? undefined);
const draft = ref(props.text ?? "");
const rerunning = ref(false);

const confirming = computed(() => props.mode === "confirm");
const correcting = computed(() => choice.value === "partly" || choice.value === "wrong");
const cleanText = computed(() => draft.value.trim());
const visibleClass = computed(() => causeClasses.find((value) => value === cause.value));
const extraClass = computed(() => otherCauseClasses.find((value) => value === cause.value));
const canSave = computed(() =>
  confirming.value ? Boolean(cleanText.value && cause.value) : Boolean(choice.value),
);
const textLabel = computed(() => {
  if (confirming.value) return t("alerts.incidents.investigate.feedback.causeText");
  if (choice.value === "wrong") return t("alerts.incidents.investigate.feedback.actualCause");
  return t("alerts.incidents.investigate.feedback.missed");
});

function selectVerdict(value: unknown) {
  const verdict = verdicts.find((option) => option === value);
  if (verdict) choice.value = verdict;
}

function selectClass(value: unknown) {
  const selection = RESOLUTION_CAUSES.find((option) => option === value);
  if (selection) cause.value = selection;
}

function submit(rerun: boolean) {
  if (props.busy || !canSave.value) return;
  if (confirming.value) {
    if (cause.value) emit("confirm", { cause_class: cause.value, cause_text: cleanText.value });
    return;
  }
  if (!choice.value || (rerun && (!props.canRerun || !correcting.value || !cleanText.value)))
    return;
  rerunning.value = rerun;
  emit("save", {
    verdict: choice.value,
    ...(correcting.value && cause.value ? { causeClass: cause.value } : {}),
    ...(correcting.value && cleanText.value ? { text: cleanText.value } : {}),
    rerun,
  });
}
</script>
