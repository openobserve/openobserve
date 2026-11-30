<template>
  <ODialog
    open
    size="sm"
    data-test="record-fix-dialog"
    :title="
      t(editOnly ? 'alerts.incidents.record.conditionTitle' : 'alerts.incidents.record.question')
    "
    :persistent="busy"
    :form-id="formId"
    :primary-button-label="
      t(editOnly ? 'alerts.incidents.record.applyCondition' : 'alerts.incidents.record.fix')
    "
    :primary-button-disabled="!valid"
    :primary-button-loading="busy"
    :secondary-button-label="t('alerts.incidents.record.cancel')"
    @update:open="!$event && emit('close')"
    @click:secondary="emit('close')"
  >
    <form :id="formId" class="grid gap-3" @submit.prevent="submit">
      <OTextarea
        v-if="!editOnly"
        v-model="summary"
        autofocus
        :label="t('alerts.incidents.record.kind.fix')"
        :rows="2"
        :maxlength="2000"
        :disabled="busy"
      />
      <div class="bg-surface-subtle border-border-subtle rounded-surface grid gap-2 border p-3">
        <div class="flex items-start justify-between gap-2">
          <p class="text-compact text-text-heading">
            <strong v-if="preview?.state === 'ready'">{{
              t("alerts.incidents.recovery.title")
            }}</strong>
            {{ condition }}
          </p>
          <OButton
            v-if="preview?.state === 'ready' && !editOnly"
            variant="link"
            size="xs"
            :aria-expanded="editing"
            @click="editing = !editing"
          >
            {{ t("alerts.incidents.record.edit") }}
          </OButton>
        </div>
        <div v-if="editing && preview?.state === 'ready'" class="grid grid-cols-2 gap-2">
          <OInput
            :model-value="recover"
            @update:model-value="recoverEdit = $event"
            type="number"
            step="any"
            :label="t('alerts.incidents.record.recoverThreshold')"
          />
          <OInput
            :model-value="alert"
            @update:model-value="alertEdit = $event"
            type="number"
            step="any"
            :label="t('alerts.incidents.record.alertThreshold')"
          />
          <OInput
            :model-value="minutes"
            @update:model-value="minutesEdit = $event"
            type="number"
            :min="1"
            :max="120"
            :label="t('alerts.incidents.record.effectMinutes')"
          />
        </div>
        <p v-if="preview?.state === 'ready' && validEffect" class="text-text-secondary text-xs">
          {{
            t("alerts.incidents.record.effectAndCheck", {
              minutes: Number(minutes),
              time: respondTime((now + Number(minutes) * 60_000) * 1_000, timezone),
            })
          }}
        </p>
      </div>
      <p v-if="!editOnly" class="text-text-secondary text-xs">
        {{ t("alerts.incidents.record.consequence") }}
      </p>
      <p v-if="error" role="alert" class="text-badge-error-soft-text text-compact">{{ error }}</p>
    </form>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, ref, useId } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import type { IncidentDefaultRecoveryCondition, IncidentRecordRequest } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { respondTime } from "@/utils/incidents/respondAdapter";
import { recoveryConditionText } from "./recoveryState";

const props = defineProps<{
  preview?: IncidentDefaultRecoveryCondition;
  watch?: IncidentRecordRequest["watch"];
  expectEffectSecs?: number;
  now: number;
  timezone: string;
  busy?: boolean;
  error?: string;
  editOnly?: boolean;
}>();
const emit = defineEmits<{
  close: [];
  record: [request: IncidentRecordRequest];
  condition: [watch: IncidentRecordRequest["watch"], seconds?: number];
}>();
const { t } = useI18nTyped();
const formId = useId();
const summary = ref("");
const editing = ref(props.editOnly === true);
const recoverEdit = ref<string | number>();
const alertEdit = ref<string | number>();
const minutesEdit = ref<string | number>();
const recover = computed(
  () =>
    recoverEdit.value ?? props.watch?.recover_threshold ?? props.preview?.recover_threshold ?? "",
);
const alert = computed(
  () => alertEdit.value ?? props.watch?.alert_threshold ?? props.preview?.alert_threshold ?? "",
);
const minutes = computed(() => {
  if (minutesEdit.value !== undefined) return minutesEdit.value;
  const seconds = props.expectEffectSecs ?? props.preview?.expect_effect_secs;
  return seconds === undefined ? "" : seconds / 60;
});
const validEffect = computed(() => Number(minutes.value) >= 1 && Number(minutes.value) <= 120);
const validNumber = (value: string | number | undefined) =>
  value === undefined || (value !== "" && Number.isFinite(Number(value)));
const valid = computed(
  () =>
    (props.editOnly ? props.preview?.state === "ready" : summary.value.trim().length > 0) &&
    (minutesEdit.value === undefined || validEffect.value) &&
    validNumber(recoverEdit.value) &&
    validNumber(alertEdit.value),
);
const condition = computed(() =>
  recoveryConditionText(
    t,
    props.preview && {
      ...props.preview,
      recover_threshold:
        recover.value === "" ? props.preview.recover_threshold : Number(recover.value),
      alert_threshold: alert.value === "" ? props.preview.alert_threshold : Number(alert.value),
    },
  ),
);

function submit() {
  if (props.busy || !valid.value) return;
  const seconds =
    minutesEdit.value === undefined
      ? props.expectEffectSecs
      : Math.round(Number(minutesEdit.value) * 60);
  const watch =
    recoverEdit.value !== undefined || alertEdit.value !== undefined
      ? {
          ...props.watch,
          ...(recoverEdit.value !== undefined && { recover_threshold: Number(recoverEdit.value) }),
          ...(alertEdit.value !== undefined && { alert_threshold: Number(alertEdit.value) }),
        }
      : props.watch;
  if (props.editOnly) {
    emit("condition", watch, seconds);
    return;
  }
  emit("record", {
    summary: summary.value.trim(),
    kind: "fix",
    expect_effect_secs: seconds,
    watch,
  });
}
</script>
