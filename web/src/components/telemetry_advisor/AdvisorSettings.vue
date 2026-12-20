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
  <OPageLayout
    :title="t('telemetryAdvisor.settings.title')"
    :subtitle="t('telemetryAdvisor.settings.subtitle')"
    icon="data-usage"
    :back="{ label: t('telemetryAdvisor.title'), onClick: openPage }"
    data-test="telemetry-advisor-settings"
  >
    <div class="flex flex-col gap-4">
      <div v-if="configQuery.isPending.value" class="flex flex-col gap-3">
        <OSkeleton class="rounded-default h-14 w-full" />
        <OSkeleton class="rounded-default h-14 w-full" />
      </div>
      <OBanner
        v-else-if="configQuery.isError.value"
        variant="error"
        data-test="telemetry-advisor-settings-load-error"
      >
        {{ raw(serverMessage(configQuery.error.value)) }}
        <template #actions>
          <OButton variant="outline" size="sm" @click="reload">{{
            t("telemetryAdvisor.retry")
          }}</OButton>
        </template>
      </OBanner>
      <template v-else-if="config">
        <AdvisorSettingsForm :key="config.updated_at" :config="config" />

        <OFormSection :title="t('telemetryAdvisor.settings.runNowHeading')">
          <div class="flex flex-col gap-3">
            <OText variant="body" as="p">{{ t("telemetryAdvisor.settings.runNowHint") }}</OText>
            <div class="flex flex-wrap items-center gap-3">
              <OButton
                variant="outline"
                size="sm-action"
                icon-left="play-arrow"
                :loading="run.isPending.value"
                :disabled="!config.enabled || !config.can_run"
                data-test="telemetry-advisor-settings-run"
                @click="runNow"
              >
                {{ t("telemetryAdvisor.settings.runNow") }}
              </OButton>
              <OText
                v-if="!config.can_run"
                variant="meta"
                as="span"
                data-test="telemetry-advisor-settings-run-denied"
              >
                {{ t("telemetryAdvisor.noPostRight") }}
              </OText>
              <OText v-else-if="!config.enabled" variant="meta" as="span">
                {{ t("telemetryAdvisor.settings.runNeedsEnabled") }}
              </OText>
            </div>
            <OText variant="meta" as="p" data-test="telemetry-advisor-settings-last-run">{{
              lastRunLine
            }}</OText>
            <OBanner v-if="lastRun?.error" variant="warning" dense>
              {{ t("telemetryAdvisor.status.failed", { error: raw(lastRun.error) }) }}
            </OBanner>
            <OText variant="meta" as="p">{{ t("telemetryAdvisor.settings.storedNote") }}</OText>
          </div>
        </OFormSection>

        <OFormSection :title="t('telemetryAdvisor.settings.rulesHeading')">
          <dl
            class="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm"
            data-test="telemetry-advisor-settings-rules"
          >
            <template v-for="rule in rules" :key="rule.key">
              <dt class="font-medium">{{ rule.label }}</dt>
              <dd class="text-text-secondary">{{ rule.text }}</dd>
            </template>
          </dl>
          <OText variant="meta" as="p" class="mt-3">{{
            t("telemetryAdvisor.settings.rulesNote")
          }}</OText>
        </OFormSection>
      </template>
    </div>
  </OPageLayout>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useRouter } from "vue-router";
import { useMutation, useQuery } from "@tanstack/vue-query";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatElapsed, formatOrgTime } from "@/utils/formatters";
import { FINDING_KINDS, serverMessage } from "@/services/telemetry_advisor";
import {
  advisorConfigQuery,
  advisorSummaryQuery,
  requestAdvisorRunMutation,
} from "@/services/telemetry_advisor.queries";
import { useLeaveIfTelemetryAdvisorOff } from "@/composables/telemetryAdvisor/useTelemetryAdvisorEnabled";
import analytics from "@/services/product_analytics";
import AdvisorSettingsForm from "./AdvisorSettingsForm.vue";

const { t } = useI18nTyped();
useLeaveIfTelemetryAdvisorOff();
const router = useRouter();
const orgId = useOrgId();
const configQuery = useQuery(() =>
  Object.assign(advisorConfigQuery(orgId.value), { enabled: !!orgId.value }),
);
const summaryQuery = useQuery(() =>
  Object.assign(advisorSummaryQuery(orgId.value), { enabled: !!orgId.value }),
);
const config = computed(() => configQuery.data.value ?? null);
const lastRun = computed(() => summaryQuery.data.value?.last_run ?? null);
const run = useMutation(() => requestAdvisorRunMutation(orgId.value));

const lastRunLine = computed(() => {
  const r = lastRun.value;
  if (!r) return t("telemetryAdvisor.settings.noRunYet");
  return t("telemetryAdvisor.settings.lastRun", {
    time: raw(formatOrgTime(r.finished_at / 1000)),
    took: raw(formatElapsed(r.duration_ms)),
    covered: r.streams_total - r.streams_failed,
    total: r.streams_total,
  });
});

const rules = computed(() => [
  ...FINDING_KINDS.map((key) => ({
    key,
    label: t(`telemetryAdvisor.kind.${key}`),
    text: t(`telemetryAdvisor.rules.${key}`),
  })),
  {
    key: "log_pattern",
    label: t("telemetryAdvisor.settings.patternRuleLabel"),
    text: t("telemetryAdvisor.settings.patternRule"),
  },
]);

async function runNow() {
  try {
    const res = await run.mutateAsync();
    analytics.track("telemetry_advisor_run_requested", { status: res.status });
    toast({ message: t(`telemetryAdvisor.settings.run_${res.status}`), variant: "success" });
  } catch (error) {
    toast({
      message: t("telemetryAdvisor.settings.runFailed", {
        message: raw(serverMessage(error) ?? ""),
      }),
      variant: "error",
    });
  }
}

const reload = () => void configQuery.refetch();
const openPage = () =>
  router.push({ name: "telemetryAdvisor", query: { org_identifier: orgId.value } });
</script>
