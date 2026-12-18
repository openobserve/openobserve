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
    :title="t('telemetryAdvisor.redaction.title')"
    :form-id="formId"
    :primary-button-label="t('telemetryAdvisor.redaction.confirm')"
    :secondary-button-label="t('common.cancel')"
    data-test="telemetry-advisor-redaction-dialog"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <OForm :id="formId" :form="form">
      <div class="flex flex-col gap-4">
        <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt class="text-text-secondary">{{ t("telemetryAdvisor.redaction.stream") }}</dt>
          <dd>
            <OText variant="mono">{{ finding.stream_name }}</OText>
          </dd>
          <dt class="text-text-secondary">{{ t("telemetryAdvisor.redaction.field") }}</dt>
          <dd>
            <OText variant="mono">{{ finding.field }}</OText>
          </dd>
          <dt class="text-text-secondary">{{ t("telemetryAdvisor.redaction.pattern") }}</dt>
          <dd>{{ finding.pattern_name }}</dd>
          <dt class="text-text-secondary">{{ t("telemetryAdvisor.redaction.regex") }}</dt>
          <dd>
            <OText variant="mono" class="break-all">{{ finding.pattern_regex }}</OText>
          </dd>
        </dl>
        <OBanner v-if="!finding.pattern_id" variant="info" dense>
          {{ t("telemetryAdvisor.redaction.createsPattern") }}
        </OBanner>
        <OFormOptionGroup
          name="policy"
          type="radio"
          orientation="horizontal"
          :label="t('telemetryAdvisor.redaction.policy')"
          :options="policyOptions"
          data-test="telemetry-advisor-redaction-policy"
        />
        <OFormOptionGroup
          name="applyAt"
          type="radio"
          orientation="horizontal"
          :label="t('telemetryAdvisor.redaction.applyAt')"
          :options="applyAtOptions"
          data-test="telemetry-advisor-redaction-apply-at"
        />
        <OText variant="meta" as="p">{{ t("telemetryAdvisor.redaction.note") }}</OText>
      </div>
    </OForm>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, useId } from "vue";
import { useMutation } from "@tanstack/vue-query";
import { z } from "zod";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormOptionGroup from "@/lib/forms/OptionGroup/OFormOptionGroup.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { serverMessage, type FindingView } from "@/services/telemetry_advisor";
import { configureRedactionMutation } from "@/services/telemetry_advisor.queries";
import analytics from "@/services/product_analytics";
import type { RedactionApplyAt, RedactionPolicy } from "./advisorRedaction";

const props = defineProps<{ open: boolean; finding: FindingView }>();
const emit = defineEmits<{ "update:open": [boolean]; saved: [FindingView] }>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const formId = `telemetry-advisor-redaction-${useId()}`;
const configure = useMutation(() => configureRedactionMutation(orgId.value));

type RedactionForm = {
  policy: RedactionPolicy;
  applyAt: RedactionApplyAt;
};

const form = useOForm<RedactionForm>({
  // Search time first: it hides values without rewriting what is stored.
  defaultValues: { policy: "Redact", applyAt: "AtSearch" },
  schema: z.object({
    policy: z.enum(["Redact", "DropField", "Hash"]),
    applyAt: z.enum(["AtSearch", "AtIngestion", "Both"]),
  }),
  onSubmit: submit,
});

const policyOptions = computed(() => [
  { value: "Redact", label: t("regex_patterns.redact") },
  { value: "DropField", label: t("regex_patterns.drop") },
  { value: "Hash", label: t("regex_patterns.hash") },
]);
const applyAtOptions = computed(() => [
  { value: "AtSearch", label: t("telemetryAdvisor.redaction.atSearch") },
  { value: "AtIngestion", label: t("telemetryAdvisor.redaction.atIngestion") },
  { value: "Both", label: t("telemetryAdvisor.redaction.both") },
]);

async function submit(values: RedactionForm) {
  const finding = props.finding;
  try {
    await configure.mutateAsync({
      stream: finding.stream_name,
      field: finding.field,
      patternName: finding.pattern_name ?? "",
      patternId: finding.pattern_id ?? "",
      patternRegex: finding.pattern_regex ?? "",
      policy: values.policy,
      applyAt: values.applyAt,
    });
    analytics.track("telemetry_advisor_redaction_configured", { policy: values.policy });
    toast({ message: t("telemetryAdvisor.redaction.done"), variant: "success" });
    emit("saved", finding);
    emit("update:open", false);
  } catch (error) {
    toast({
      message: t("telemetryAdvisor.redaction.failed", { message: raw(serverMessage(error) ?? "") }),
      variant: "error",
    });
  }
}
</script>
