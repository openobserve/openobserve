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
  <div class="flex h-full min-h-0 flex-col">
    <AdvisorStreamDetail
      v-if="openStream"
      :key="`${openStream.type}/${openStream.stream}`"
      :stream-type="openStream.type"
      :stream="openStream.stream"
    />
    <OPageLayout
      v-else
      :title="t('telemetryAdvisor.title')"
      :subtitle="t('telemetryAdvisor.subtitle')"
      icon="data-usage"
      bleed
      tabs-below
      data-test="telemetry-advisor-page"
    >
      <template #title>
        <span class="inline-flex max-w-full min-w-0 items-center gap-2">
          <span class="truncate">{{ t("telemetryAdvisor.title") }}</span>
          <BetaBadge class="shrink-0" />
        </span>
      </template>
      <template #actions>
        <OText
          v-if="lastRun"
          variant="meta"
          class="whitespace-nowrap max-md:hidden"
          data-test="telemetry-advisor-last-run"
        >
          {{ lastRun }}
        </OText>
        <OButton
          variant="outline"
          size="sm"
          icon-left="settings"
          data-test="telemetry-advisor-settings"
          @click="openSettings"
        >
          {{ t("telemetryAdvisor.settings.open") }}
        </OButton>
      </template>

      <template v-if="!isOff && !streamInUrl" #header-tabs>
        <OTabs :model-value="activeTab" align="left" @change="onTabChange($event as AdvisorTab)">
          <OTab
            v-for="tab in tabs"
            :key="tab.name"
            :name="tab.name"
            :data-test="`telemetry-advisor-tab-${tab.name}`"
          >
            <span>{{ tab.label }}</span>
          </OTab>
        </OTabs>
      </template>

      <div class="flex h-full min-h-0 flex-col">
        <div v-if="configQuery.isPending.value" class="flex flex-col gap-3 p-4">
          <OSkeleton class="rounded-default h-14 w-full" />
          <OSkeleton class="rounded-default h-48 w-full" />
        </div>
        <OEmptyState
          v-else-if="configQuery.isError.value"
          preset="load-error"
          size="hero"
          :description="raw(serverMessage(configQuery.error.value))"
          data-test="telemetry-advisor-load-error"
          @action="refreshAll"
        />
        <AdvisorOffState v-else-if="config && isOff" :config="config" />
        <template v-else>
          <AdvisorRunStatus class="shrink-0" />
          <div class="flex min-h-0 flex-1 flex-col">
            <AdvisorOverview v-if="activeTab === 'overview'" />
            <AdvisorStreamList
              v-else-if="isStreamType(activeTab)"
              :key="activeTab"
              :stream-type="activeTab"
            />
            <AdvisorSensitive v-else-if="activeTab === 'sensitive'" />
            <AdvisorApplied v-else-if="activeTab === 'applied'" />
            <AdvisorIgnored v-else-if="activeTab === 'ignored'" />
          </div>
        </template>
      </div>
    </OPageLayout>
    <AdvisorRuleDrawer />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useQuery } from "@tanstack/vue-query";
import BetaBadge from "@/components/common/BetaBadge.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { formatOrgDay, formatOrgTime } from "@/utils/formatters";
import { serverMessage } from "@/services/telemetry_advisor";
import { advisorConfigQuery, advisorSummaryQuery } from "@/services/telemetry_advisor.queries";
import { useLeaveIfTelemetryAdvisorOff } from "@/composables/telemetryAdvisor/useTelemetryAdvisorEnabled";
import analytics from "@/services/product_analytics";
import AdvisorOffState from "@/components/telemetry_advisor/AdvisorOffState.vue";
import AdvisorRunStatus from "@/components/telemetry_advisor/AdvisorRunStatus.vue";
import AdvisorOverview from "@/components/telemetry_advisor/AdvisorOverview.vue";
import AdvisorStreamList from "@/components/telemetry_advisor/AdvisorStreamList.vue";
import AdvisorSensitive from "@/components/telemetry_advisor/AdvisorSensitive.vue";
import AdvisorIgnored from "@/components/telemetry_advisor/AdvisorIgnored.vue";
import AdvisorApplied from "@/components/telemetry_advisor/AdvisorApplied.vue";
import AdvisorRuleDrawer from "@/components/telemetry_advisor/AdvisorRuleDrawer.vue";
import AdvisorStreamDetail from "@/components/telemetry_advisor/AdvisorStreamDetail.vue";
import {
  advisorLocation,
  isStreamType,
  resolveTab,
  type AdvisorTab,
} from "@/components/telemetry_advisor/advisorRoute";

const { t } = useI18nTyped();
useLeaveIfTelemetryAdvisorOff();
const route = useRoute();
const router = useRouter();
const orgId = useOrgId();

const configQuery = useQuery(() =>
  Object.assign(advisorConfigQuery(orgId.value), { enabled: !!orgId.value }),
);
const summaryQuery = useQuery(() =>
  Object.assign(advisorSummaryQuery(orgId.value), { enabled: !!orgId.value }),
);
const config = computed(() => configQuery.data.value ?? null);
const isOff = computed(() => config.value?.enabled === false);

const tabs = computed<{ name: AdvisorTab; label: I18nText }[]>(() => [
  { name: "overview", label: t("telemetryAdvisor.tabs.overview") },
  { name: "logs", label: t("telemetryAdvisor.tabs.logs") },
  { name: "metrics", label: t("telemetryAdvisor.tabs.metrics") },
  { name: "traces", label: t("telemetryAdvisor.tabs.traces") },
  { name: "sensitive", label: t("telemetryAdvisor.tabs.sensitive") },
  { name: "applied", label: t("telemetryAdvisor.tabs.applied") },
  { name: "ignored", label: t("telemetryAdvisor.tabs.ignored") },
]);

const activeTab = computed(() => resolveTab(route.query));
const streamInUrl = computed(() => {
  const stream = route.query.stream;
  const tab = activeTab.value;
  return typeof stream === "string" && stream && isStreamType(tab) ? { type: tab, stream } : null;
});

/** The stream page replaces this one once the config says that the Advisor is on. */
const openStream = computed(() =>
  configQuery.isSuccess.value && !isOff.value ? streamInUrl.value : null,
);

const lastRun = computed<I18nText | null>(() => {
  const run = summaryQuery.data.value?.last_run;
  if (!run) return null;
  const at = run.finished_at / 1000;
  return t("telemetryAdvisor.lastRun", {
    date: raw(formatOrgDay(at)),
    // Measured against itself, the stamp is the time alone.
    time: raw(formatOrgTime(at, { now: at })),
  });
});

const onTabChange = (tab: AdvisorTab) => router.replace(advisorLocation(orgId.value, { tab }));
const openSettings = () =>
  router.push({ name: "telemetryAdvisorSettings", query: { org_identifier: orgId.value } });
const refreshAll = () => {
  void configQuery.refetch();
  void summaryQuery.refetch();
};

onMounted(() => analytics.track("telemetry_advisor_opened"));
</script>
