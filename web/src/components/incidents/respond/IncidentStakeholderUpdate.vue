<template>
  <ODialog
    :open="open"
    :title="t('alerts.incidents.stakeholder.title')"
    :form-id="formId"
    :persistent="saving"
    :primary-button-label="t('alerts.incidents.stakeholder.send')"
    primary-button-data-test="incident-stakeholder-send"
    :primary-button-disabled="draft.isPending.value || loadingStatusPage"
    :secondary-button-label="t('common.cancel')"
    secondary-button-variant="outline"
    size="sm"
    data-test="incident-stakeholder-dialog"
    @click:secondary="setOpen(false)"
    @update:open="setOpen"
  >
    <template #trigger>
      <OButton
        variant="outline"
        size="sm-action"
        icon-left="send"
        data-test="incident-stakeholder-update"
      >
        {{ t("alerts.incidents.stakeholder.title") }}
      </OButton>
    </template>
    <OForm :id="formId" :form="form" class="flex flex-col gap-4">
      <OFormSelect
        name="audience"
        :label="t('alerts.incidents.stakeholder.audience')"
        :options="audienceOptions"
        :disabled="saving"
        :searchable="false"
        size="sm"
        data-test="incident-stakeholder-audience"
      />
      <div
        v-if="draft.isPending.value"
        class="text-text-secondary flex items-center gap-2 text-sm"
        role="status"
      >
        <OSpinner size="sm" />
        {{ t("common.loading") }}
      </div>
      <div
        v-else-if="draft.isError.value"
        class="text-text-secondary flex items-center gap-2 text-sm"
        role="status"
      >
        {{ t("alerts.incidents.stakeholder.draftFailed") }}
        <OButton
          size="xs"
          variant="link"
          data-test="incident-stakeholder-draft-retry"
          @click="draft.refetch()"
        >
          {{ t("common.retry") }}
        </OButton>
      </div>
      <OFormTextarea
        name="text"
        :label="t('alerts.incidents.stakeholder.message')"
        :disabled="saving || draft.isPending.value"
        :rows="4"
        size="sm"
        data-test="incident-stakeholder-message"
      />
      <OFormCheckbox
        v-if="canMirror"
        name="also_status_page"
        :label="t('alerts.incidents.stakeholder.alsoStatusPage')"
        :disabled="saving"
        data-test="incident-stakeholder-mirror"
      />
      <p v-if="error" class="text-badge-error-soft-text text-compact" role="alert">{{ error }}</p>
    </OForm>
  </ODialog>
</template>

<script setup lang="ts">
import { useMutation, useQuery } from "@tanstack/vue-query";
import { computed, ref, useId, watch } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OFormCheckbox from "@/lib/forms/Checkbox/OFormCheckbox.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { incidentRequestError, type Incident } from "@/services/incidents";
import {
  canUpdateStatusPage,
  incidentStatusPageQuery,
  sendStakeholderUpdateMutation,
  stakeholderDraftQuery,
} from "@/services/incidentStatusPage.queries";
import analytics from "@/services/product_analytics";
import { useI18nTyped } from "@/types/i18n";
import {
  stakeholderAudiences,
  stakeholderUpdateDefaults,
  stakeholderUpdateSchema,
  type StakeholderUpdateValues,
} from "./IncidentStakeholderUpdate.schema";

const props = defineProps<{ incident: Incident }>();

const { t } = useI18nTyped();
const formId = useId();
const open = ref(false);
const error = ref("");
const org = computed(() => props.incident.org_id);
const id = computed(() => props.incident.id);
const form = useOForm({
  schema: stakeholderUpdateSchema(t),
  defaultValues: stakeholderUpdateDefaults,
  onSubmit: send,
});
const audience = form.useStore(({ values }) => values.audience);
const saving = form.useStore(({ isSubmitting }) => isSubmitting);
const audienceOptions = computed(() =>
  stakeholderAudiences.map((value) => ({
    value,
    label: t(`alerts.incidents.stakeholder.${value}`),
  })),
);
const draft = useQuery(() => ({
  ...stakeholderDraftQuery(org.value, id.value, audience.value),
  enabled: open.value,
}));
const status = useQuery(() => ({
  ...incidentStatusPageQuery(org.value, id.value),
  enabled: open.value && !props.incident.security_case,
}));
const canMirror = computed(
  () =>
    !props.incident.security_case &&
    status.isSuccess.value &&
    canUpdateStatusPage(status.data.value),
);
const loadingStatusPage = computed(() => status.isPending.value && status.isFetching.value);
const mutation = useMutation(() => sendStakeholderUpdateMutation(org.value, id.value));

watch([org, id], () => setOpen(false));
watch(
  [open, audience, draft.data],
  ([isOpen, selectedAudience, data], [wasOpen, previousAudience]) => {
    if (!isOpen) return;
    const text = data?.audience === selectedAudience ? data.text : "";
    if (!wasOpen || selectedAudience !== previousAudience) {
      form.reset({
        audience: selectedAudience,
        text,
        also_status_page: form.state.values.also_status_page,
      });
    } else if (text && !form.getFieldMeta("text")?.isDirty) {
      form.setFieldValue("text", text, { dontUpdateMeta: true });
    }
  },
);

function setOpen(value: boolean) {
  if (value === open.value) return;
  if (value) {
    form.reset(stakeholderUpdateDefaults);
    analytics.track("incident_stakeholder_update_opened");
  }
  open.value = value;
  error.value = "";
}

async function send(values: StakeholderUpdateValues) {
  if (draft.isPending.value || loadingStatusPage.value) return;
  error.value = "";
  try {
    await mutation.mutateAsync({
      audience: values.audience,
      text: values.text.trim(),
      ...(canMirror.value ? { also_status_page: values.also_status_page } : {}),
    });
    toast({ variant: "success", message: t("alerts.incidents.stakeholder.sent") });
    setOpen(false);
  } catch (failure) {
    error.value = incidentRequestError(failure) ?? t("alerts.incidents.stakeholder.sendFailed");
  }
}
</script>
