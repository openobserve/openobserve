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
    :primary-button-label="t('telemetryAdvisor.redaction.redact')"
    :secondary-button-label="t('common.cancel')"
    data-test="telemetry-advisor-redaction-dialog"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <OForm :id="formId" :form="form">
      <div class="flex flex-col gap-4">
        <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm wrap-anywhere">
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
          <dt class="text-text-secondary">{{ t("telemetryAdvisor.columns.evidence") }}</dt>
          <dd data-test="telemetry-advisor-redaction-evidence">{{ raw(finding.evidence) }}</dd>
          <dt class="text-text-secondary">{{ t("telemetryAdvisor.redaction.regex") }}</dt>
          <dd class="min-w-0">
            <OTruncatedText as="div" class="font-mono text-xs leading-5">{{
              finding.pattern_regex
            }}</OTruncatedText>
          </dd>
        </dl>
        <OBanner v-if="!finding.pattern_id" variant="info" dense>
          {{ t("telemetryAdvisor.redaction.createsPattern") }}
        </OBanner>
        <div class="flex gap-4 max-md:flex-col" data-test="telemetry-advisor-redaction-options">
          <div class="flex flex-1 flex-col gap-1.5">
            <OText variant="label" as="span">{{ t("regex_patterns.when_value_matches") }}</OText>
            <OFormRadioGroup name="policy" orientation="vertical">
              <ORadio
                v-for="option in policyOptions"
                :key="option.value"
                :value="option.value"
                size="sm"
                :data-test="`telemetry-advisor-redaction-policy-${option.value}`"
              >
                <template #label>
                  <span class="font-semibold">{{ option.label }}</span>
                  <span class="text-text-secondary ms-2 text-xs font-normal">{{
                    option.hint
                  }}</span>
                </template>
              </ORadio>
            </OFormRadioGroup>
          </div>
          <OSeparator vertical class="max-md:hidden" />
          <OSeparator class="md:hidden" />
          <div class="flex min-w-30 flex-col gap-1.5">
            <OText variant="label" as="span">{{ t("regex_patterns.detect_at") }}</OText>
            <OFormCheckboxGroup name="detectAt">
              <OCheckbox
                size="sm"
                val="AtIngestion"
                :label="t('regex_patterns.ingestion')"
                data-test="telemetry-advisor-redaction-ingestion"
              />
              <OCheckbox
                size="sm"
                val="AtSearch"
                :label="t('regex_patterns.query')"
                data-test="telemetry-advisor-redaction-query"
              />
            </OFormCheckboxGroup>
          </div>
        </div>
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
import OFormRadioGroup from "@/lib/forms/Radio/OFormRadioGroup.vue";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import OFormCheckboxGroup from "@/lib/forms/Checkbox/OFormCheckboxGroup.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { serverMessage, type FindingView } from "@/services/telemetry_advisor";
import { configureRedactionMutation } from "@/services/telemetry_advisor.queries";
import analytics from "@/services/product_analytics";
import { applyAtOf, type RedactionDetectAt, type RedactionPolicy } from "./advisorRedaction";

const props = defineProps<{ open: boolean; finding: FindingView }>();
const emit = defineEmits<{ "update:open": [boolean]; saved: [FindingView] }>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const formId = `telemetry-advisor-redaction-${useId()}`;
const configure = useMutation(() => configureRedactionMutation(orgId.value));

type RedactionForm = {
  policy: RedactionPolicy;
  detectAt: RedactionDetectAt[];
};

const form = useOForm<RedactionForm>({
  // Search time first: it hides values without rewriting what is stored.
  defaultValues: { policy: "Redact", detectAt: ["AtSearch"] },
  schema: z.object({
    policy: z.enum(["Redact", "DropField", "Hash"]),
    detectAt: z
      .array(z.enum(["AtSearch", "AtIngestion"]))
      .min(1, t("regex_patterns.select_detect_at_option")),
  }),
  onSubmit: submit,
});

const policyOptions = computed(() => [
  {
    value: "Redact",
    label: t("regex_patterns.redact"),
    hint: t("regex_patterns.redact_hint"),
  },
  { value: "DropField", label: t("regex_patterns.drop"), hint: t("regex_patterns.drop_hint") },
  { value: "Hash", label: t("regex_patterns.hash"), hint: t("regex_patterns.hash_hint") },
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
      applyAt: applyAtOf(values.detectAt),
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
