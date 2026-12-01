<template>
  <OForm
    v-slot="{ isSubmitting }"
    :default-values="initial"
    :schema="schema"
    class="flex flex-col gap-2"
    novalidate
    @submit="save"
  >
    <div class="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
      <OFormInput
        name="recover_threshold"
        type="number"
        :model-modifiers="{ number: true }"
        :label="t('alerts.incidents.recovery.recoverThreshold')"
        :suffix="check.measure?.unit"
        :disabled="busy"
        autofocus
      />
      <OFormInput
        name="alert_threshold"
        type="number"
        :model-modifiers="{ number: true }"
        :label="t('alerts.incidents.recovery.relapseThreshold')"
        :suffix="check.measure?.unit"
        :disabled="busy"
      />
      <OFormInput
        name="expect_effect_secs"
        type="number"
        :model-modifiers="{ number: true }"
        :label="t('alerts.incidents.recovery.effectSeconds')"
        :disabled="busy"
      />
      <OFormInput
        name="volume_floor_pct"
        type="number"
        :model-modifiers="{ number: true }"
        :label="t('alerts.incidents.recovery.volumeFloor')"
        suffix="%"
        :disabled="busy"
      />
    </div>
    <p v-if="error" class="text-badge-error-soft-text text-compact" role="alert">
      {{ error }}
    </p>
    <div class="flex flex-wrap items-center gap-2">
      <OButton
        variant="ghost-destructive"
        size="sm-action"
        :class="{ 'min-h-11': phone }"
        :disabled="busy"
        @click="mutate()"
      >
        {{ t("alerts.incidents.recovery.cancelCheck") }}
      </OButton>
      <div class="ms-auto flex flex-wrap gap-2">
        <OButton
          variant="outline"
          size="sm-action"
          :class="{ 'min-h-11': phone }"
          :disabled="busy"
          @click="emit('close')"
        >
          {{ t("common.cancel") }}
        </OButton>
        <OButton
          variant="primary"
          size="sm-action"
          type="submit"
          :class="{ 'min-h-11': phone }"
          :loading="isSubmitting"
          :disabled="busy"
        >
          {{ t("common.save") }}
        </OButton>
      </div>
    </div>
  </OForm>
</template>

<script setup lang="ts">
import { useMutation } from "@tanstack/vue-query";
import { ref } from "vue";
import { z } from "zod";
import OButton from "@/lib/core/Button/OButton.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import incidents, {
  incidentRequestError,
  type IncidentRecoveryCheck,
  type IncidentRecoveryCheckPatch,
} from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";

const props = defineProps<{
  org: string;
  incidentId: string;
  check: IncidentRecoveryCheck;
  phone?: boolean;
}>();
const emit = defineEmits<{ close: []; changed: [] }>();
const { t } = useI18nTyped();

const initial = {
  recover_threshold: props.check.recover_threshold ?? "",
  alert_threshold: props.check.alert_threshold ?? "",
  expect_effect_secs: props.check.expect_effect_secs ?? "",
  volume_floor_pct: props.check.volume_floor_pct ?? "",
};
const number = z.number({ error: t("alerts.incidents.recovery.invalidNumber") });
const schema = z.object({
  recover_threshold: number,
  alert_threshold: number,
  expect_effect_secs: number.int(),
  volume_floor_pct: number.int(),
});

const error = ref<string>();
const { isPending: busy, mutateAsync } = useMutation({
  mutationFn: async (body: IncidentRecoveryCheckPatch | undefined) => {
    const { org, incidentId, check } = props;
    if (body) await incidents.patchRecoveryCheck(org, incidentId, check.check_id, body);
    else await incidents.cancelRecoveryCheck(org, incidentId, check.check_id);
  },
});

async function mutate(body?: IncidentRecoveryCheckPatch) {
  if (busy.value) return;
  error.value = undefined;
  try {
    await mutateAsync(body);
    emit("changed");
  } catch (cause) {
    error.value = incidentRequestError(cause) ?? t("alerts.incidents.recovery.updateFailed");
  }
}

function save(values: typeof initial) {
  const body: IncidentRecoveryCheckPatch = {};
  for (const key of Object.keys(initial) as (keyof typeof initial)[]) {
    if (initial[key] !== values[key]) body[key] = Number(values[key]);
  }
  if (Object.keys(body).length) return mutate(body);
  emit("close");
  return undefined;
}
</script>
