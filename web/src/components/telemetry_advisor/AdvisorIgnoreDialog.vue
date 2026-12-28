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
    size="sm"
    :title="t('telemetryAdvisor.ignore.title')"
    :form-id="formId"
    :primary-button-label="t('telemetryAdvisor.ignore.confirm')"
    :secondary-button-label="t('common.cancel')"
    data-test="telemetry-advisor-ignore-dialog"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <OForm :id="formId" :form="form">
      <div class="flex flex-col gap-4">
        <OText
          variant="body"
          as="p"
          class="wrap-anywhere"
          data-test="telemetry-advisor-ignore-target"
        >
          {{ targetLine }}
        </OText>
        <OFormTextarea
          name="reason"
          :label="t('telemetryAdvisor.ignore.reason')"
          :help-text="t('telemetryAdvisor.ignore.reasonHelp')"
          :maxlength="REASON_MAX_CHARS"
          :rows="3"
          data-test="telemetry-advisor-ignore-reason"
        />
      </div>
    </OForm>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, useId } from "vue";
import { useMutation, useQueryClient } from "@tanstack/vue-query";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { httpStatus, serverMessage, type FindingView } from "@/services/telemetry_advisor";
import { ignoreFindingMutation } from "@/services/telemetry_advisor.queries";
import { telemetryAdvisorKeys } from "@/services/telemetry_advisor.querykeys";
import analytics from "@/services/product_analytics";
import { makeIgnoreSchema, REASON_MAX_CHARS, type IgnoreForm } from "./AdvisorIgnoreDialog.schema";

const props = defineProps<{
  open: boolean;
  finding: Pick<FindingView, "kind" | "stream_type" | "stream_name" | "field">;
}>();
const emit = defineEmits<{ "update:open": [boolean] }>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const formId = `telemetry-advisor-ignore-${useId()}`;
const queryClient = useQueryClient();
const ignore = useMutation(() => ignoreFindingMutation(orgId.value));

const form = useOForm<IgnoreForm>({
  defaultValues: { reason: "" },
  schema: makeIgnoreSchema(t),
  onSubmit: submit,
});

const targetLine = computed(() =>
  t("telemetryAdvisor.ignore.target", {
    kind: t(`telemetryAdvisor.kind.${props.finding.kind}`),
    target: raw(
      props.finding.field
        ? `${props.finding.stream_name} · ${props.finding.field}`
        : props.finding.stream_name,
    ),
  }),
);

async function submit(values: IgnoreForm) {
  try {
    await ignore.mutateAsync({
      kind: props.finding.kind,
      stream_type: props.finding.stream_type,
      stream_name: props.finding.stream_name,
      field: props.finding.field,
      reason: values.reason.trim() || undefined,
    });
    analytics.track("telemetry_advisor_finding_ignored", { kind: props.finding.kind });
    toast({ message: t("telemetryAdvisor.ignore.done"), variant: "success" });
  } catch (error) {
    if (httpStatus(error) !== 409) {
      toast({
        message: t("telemetryAdvisor.ignore.failed", { message: raw(serverMessage(error) ?? "") }),
        variant: "error",
      });
      return;
    }
    void queryClient.invalidateQueries({ queryKey: telemetryAdvisorKeys.results(orgId.value) });
    toast({ message: t("telemetryAdvisor.ignore.already"), variant: "info" });
  }
  form.reset();
  emit("update:open", false);
}
</script>
