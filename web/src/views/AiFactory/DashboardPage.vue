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

<!--
  One AI Factory tab backed by a dashboard that ships with the app (Facility,
  GPU Fleet, Fabric, Compute Trays). The definition comes from the licence-gated
  route and renders read-only through the dashboards renderer; nothing is saved
  to the org's dashboards. The time range is the shared scope, and the
  dashboard's own tab and variables live in the URL as `tab` and `var-<name>`.
-->
<template>
  <AiFactoryPageChrome
    :title-data-test="`ai-factory-${dashboard}-title`"
    :range="range"
    :loading="dashboardQuery.isFetching.value"
    :tenant="tenant"
    :show-freshness="false"
    @date-change="setRange"
    @refresh="onRefresh"
  >
    <OInlineNotice
      v-if="dashboardQuery.error.value"
      variant="error"
      :text="t('aiFactory.common.loadFailed')"
      :action-label="t('aiFactory.common.retry')"
      data-test="ai-factory-dashboard-error"
      @action="dashboardQuery.refetch()"
    />
    <OSpinner v-else-if="!definition" />
    <RenderDashboardCharts
      v-else
      :key="`${dashboard}:${missingStreams}`"
      :dashboardData="definition"
      :currentTimeObj="currentTimeObj"
      :viewOnly="true"
      searchType="dashboards"
      :showTabs="showTabs"
      :frame="false"
      data-test="ai-factory-dashboard"
      @variablesManagerReady="onVariablesManagerReady"
    />
  </AiFactoryPageChrome>
</template>

<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { computed, onBeforeUnmount, provide, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";

import AiFactoryPageChrome from "@/components/aiFactory/AiFactoryPageChrome.vue";
import { useAiFactoryScope } from "@/composables/aiFactory/useAiFactoryScope";
import type { useVariablesManager } from "@/composables/dashboard/useVariablesManager";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import type { AiFactoryDashboardName } from "@/services/ai_factory";
import { aiFactoryDashboardQuery } from "@/services/ai_factory.queries";
import { streamNameListQuery } from "@/services/stream.queries";
import { useI18nTyped } from "@/types/i18n";
import { convertDashboardSchemaVersion } from "@/utils/dashboard/convertDashboardSchemaVersion";
import RenderDashboardCharts from "@/views/Dashboards/RenderDashboardCharts.vue";

const props = defineProps<{ dashboard: AiFactoryDashboardName }>();

defineOptions({ name: "AiFactoryDashboardPage" });

type DashboardVariable = { query_data?: { stream?: string; field?: string } | null };
type VariablesManager = ReturnType<typeof useVariablesManager>;

const { t } = useI18nTyped();
const route = useRoute();
const router = useRouter();
const { orgId, range, tenant, params, refresh, setRange } = useAiFactoryScope();

const dashboardQuery = useQuery(() => ({
  ...aiFactoryDashboardQuery(orgId.value, props.dashboard),
  enabled: !!orgId.value,
}));

const streamsQuery = useQuery(() => ({
  ...streamNameListQuery(orgId.value, "metrics"),
  enabled: !!orgId.value,
}));

// A joined string, so a re-read list with the same names does not rebuild the dashboard.
const missingStreams = computed(() => {
  const streams = streamsQuery.data.value;
  if (!streams) return "";
  const present = new Set(streams.map((stream) => stream.name));
  const variables = dashboardQuery.data.value?.variables as
    { list?: DashboardVariable[] } | undefined;
  const names = new Set(variables?.list?.flatMap(({ query_data }) => query_data?.stream ?? []));
  return [...names].filter((name) => !present.has(name)).join(",");
});

const onRefresh = () => {
  refresh();
  // The list covers every metric of the org, so it is read again only when a new stream would change the page.
  if (missingStreams.value) void streamsQuery.refetch();
};

// The renderer mutates what it is given, and the query's data is a proxy, so JSON rather than structuredClone.
// Without an id the renderer neither reads annotations nor caches panels of a dashboard that is not saved.
const definition = computed(() => {
  const raw = dashboardQuery.data.value;
  if (!raw || streamsQuery.isPending.value) return null;
  const copy = convertDashboardSchemaVersion(JSON.parse(JSON.stringify(raw)));
  // The values API answers 400 for a stream that does not exist; a variable with no field asks for no values.
  const missing = new Set(missingStreams.value.split(","));
  copy.variables?.list?.forEach(({ query_data }: DashboardVariable) => {
    if (query_data?.stream && missing.has(query_data.stream)) query_data.field = "";
  });
  return { ...copy, dashboardId: "" } as any;
});

// Microsecond epoch in a Date: the panel loaders hand these to the query as µs.
const currentTimeObj = computed(() => ({
  __global: {
    start_time: new Date(params.value.start),
    end_time: new Date(params.value.end),
  },
}));

const tabs = computed<{ tabId: string }[]>(() => definition.value?.tabs ?? []);
const showTabs = computed(() => tabs.value.length > 1);

const selectedTabId = ref<string | null>(null);
provide("selectedTabId", selectedTabId);

const requestedTabId = () =>
  tabs.value.find((tab) => tab.tabId === route.query.tab)?.tabId ?? tabs.value[0]?.tabId ?? null;

watch(
  () => [definition.value, route.query.tab],
  () => {
    const next = requestedTabId();
    if (next !== selectedTabId.value) selectedTabId.value = next;
  },
  { immediate: true },
);

// Replace, so Back leaves the page instead of stepping through its tabs; immediate, as the seed above is set first.
watch(
  selectedTabId,
  (tabId) => {
    if (tabId === null || route.query.tab === tabId) return;
    void router.replace({ query: { ...route.query, tab: tabId } });
  },
  { immediate: true },
);

// Panels read committed variables and a read-only page has no apply button, so a pick commits itself.
let stopCommitWatch: (() => void) | undefined;

const onVariablesManagerReady = (manager: VariablesManager) => {
  stopCommitWatch?.();
  stopCommitWatch = watch(
    () =>
      [
        manager.variablesData.global,
        ...Object.values(manager.variablesData.tabs),
        ...Object.values(manager.variablesData.panels),
      ].flatMap((variables) => variables.map((variable) => variable.value)),
    () => manager.commitAll(),
    { deep: true },
  );
};

onBeforeUnmount(() => stopCommitWatch?.());
</script>
