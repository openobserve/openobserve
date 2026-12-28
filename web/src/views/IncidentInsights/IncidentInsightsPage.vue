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
    :title="t('alerts.incidents.v8.insights.title')"
    :subtitle="t('alerts.incidents.v8.insights.subtitle')"
    icon="notifications-active"
    tabs-below
    pad-y
    scroll
    data-test="incident-insights-page"
  >
    <template #header-tabs>
      <IncidentSectionTabs />
    </template>
    <template #actions>
      <InsightRangePicker :model-value="range" @update:model-value="setRange" />
    </template>
    <template #actions-overflow>
      <ORefreshButton
        layout="inline"
        variant="outline"
        :last-run-at="insights.loadedAt.value"
        :loading="insights.fetching.value"
        data-test="incident-insights-refresh"
        @click="refresh"
      />
    </template>

    <LicenseDeniedState
      v-if="insights.state.value === 'locked'"
      :features="insights.lockedFeatures.value ?? []"
      data-test="incident-insights-locked"
    />
    <OEmptyState
      v-else-if="insights.state.value === 'refused'"
      size="hero"
      preset="no-access"
      :description="t('alerts.incidents.v8.insights.forbidden')"
      data-test="incident-insights-forbidden"
    />
    <OEmptyState
      v-else-if="insights.state.value === 'failed'"
      size="hero"
      preset="load-error"
      data-test="incident-insights-error"
      @action="refresh"
    />
    <div v-else class="flex flex-col gap-3">
      <OInlineNotice
        v-if="insights.stale.value"
        class="self-start"
        :text="t('alerts.incidents.v8.insights.refreshFailed')"
        :action-label="t('common.retry')"
        data-test="incident-insights-stale"
        @action="refresh"
      />
      <OStatStrip
        :items="tiles"
        :loading="loading"
        selectable
        :tray="false"
        compact
        stacked
        data-test="incident-insights-tiles"
        @select="openTile"
      />
      <div class="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <InsightShareCard
          :title="t('alerts.incidents.v8.insights.openBySeverity')"
          :rows="open ? severityShares(t, open) : []"
          :empty-text="t('alerts.incidents.v8.insights.noOpenIncidents')"
          :loading="loading"
          test="incident-insights-severity"
        />
        <InsightShareCard
          :title="t('alerts.incidents.v8.insights.openByAi')"
          :rows="open ? aiShares(t, open) : []"
          :empty-text="t('alerts.incidents.v8.insights.noOpenIncidents')"
          :loading="loading"
          test="incident-insights-ai"
        />
        <InsightRankedCard
          class="lg:col-span-2"
          :title="t('alerts.incidents.v8.insights.openByAlert')"
          :caption="alertsCaption"
          :link="{
            to: incidentListRoute(org, { status: 'active' }),
            label: t('alerts.incidents.v8.insights.allIncidents'),
          }"
          :rows="open ? alertRows(t, org, open) : []"
          :empty-text="emptyOr(t('alerts.incidents.v8.insights.noAlerts'))"
          :loading="loading"
          test="incident-insights-alerts"
        />
        <InsightRankedCard
          :title="t('alerts.incidents.v8.insights.openByCluster')"
          :caption="clustersCaption"
          :rows="open ? clusterRows(org, open, insights.labels.value) : []"
          :empty-text="emptyOr(t('alerts.incidents.v8.insights.noClusters'))"
          :note="open?.by_cluster_cut ? t('alerts.incidents.v8.insights.clustersCut') : undefined"
          :loading="loading"
          test="incident-insights-clusters"
        />
        <InsightLongestCard :incidents="open?.longest ?? []" :loading="loading" />
        <InsightNewIncidentsCard
          class="lg:col-span-2"
          :days="insights.data.value?.new_per_day ?? []"
          :range="range"
          :loading="insights.trendsLoading.value"
        />
        <InsightShareCard
          :class="{ 'lg:col-span-2': !noisy.enabled.value }"
          :title="t('alerts.incidents.v8.insights.howResolved')"
          :caption="t('alerts.incidents.v8.insights.lastDaysUtc', { days: range })"
          :rows="resolved ? resolvedShares(t, resolved) : []"
          :empty-text="t('alerts.incidents.v8.insights.resolvedNone')"
          :loading="insights.trendsLoading.value"
          test="incident-insights-resolved"
        />
        <InsightNoisyCard v-if="noisy.enabled.value" :noisy="noisy" />
      </div>
    </div>
  </OPageLayout>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useRoute, useRouter } from "vue-router";
import IncidentSectionTabs from "@/components/alerts/incidentList/IncidentSectionTabs.vue";
import LicenseDeniedState from "@/components/common/LicenseDeniedState.vue";
import { useOrgId } from "@/composables/query";
import { useNoisyAlerts } from "@/composables/useNoisyAlerts";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import type { IncidentInsightsDays } from "@/services/incidentInsights";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { formatCount } from "@/utils/formatters";
import InsightLongestCard from "./InsightLongestCard.vue";
import InsightNewIncidentsCard from "./InsightNewIncidentsCard.vue";
import InsightNoisyCard from "./InsightNoisyCard.vue";
import InsightRangePicker from "./InsightRangePicker.vue";
import InsightRankedCard from "./InsightRankedCard.vue";
import InsightShareCard from "./InsightShareCard.vue";
import { alertRows, clusterRows, incidentListRoute } from "./insightLinks";
import { insightTiles, tileLink } from "./insightTiles";
import {
  aiShares,
  DEFAULT_RANGE,
  parseRange,
  resolvedShares,
  severityShares,
  TOP_GROUPS,
} from "./insightsModel";
import { useIncidentInsights } from "./useIncidentInsights";

defineOptions({ name: "IncidentInsightsPage" });

const { t } = useI18nTyped();
const route = useRoute();
const router = useRouter();
const org = useOrgId();

const range = computed(() => parseRange(route.query.days));
const setRange = (days: IncidentInsightsDays) => {
  const { days: _old, ...query } = route.query;
  void router.replace({
    query: days === DEFAULT_RANGE ? query : { ...query, days: String(days) },
  });
};

const insights = useIncidentInsights(org, range);
const noisy = useNoisyAlerts(org);

const open = computed(() => insights.data.value?.open);
const loading = computed(() => !open.value);
/** Kept back while they still belong to the range chosen before. */
const resolved = computed(() =>
  insights.trendsLoading.value ? undefined : insights.data.value?.resolved,
);

const tiles = computed(() =>
  insightTiles(t, {
    open: open.value,
    resolved: resolved.value,
    pages: {
      hidden: insights.pagesHidden.value,
      loading: insights.pagesLoading.value,
      failed: insights.pagesFailed.value,
      data: insights.pages.value,
    },
    days: range.value,
  }),
);
const openTile = (key: string) => {
  const link = tileLink(key, resolved.value && insights.data.value?.from);
  if (link) void router.push(incidentListRoute(org.value, link));
};

/** The server stops at ten groups, so a full list cannot say how many there are. */
const groupCaption = (count: number, all: I18nText, top: I18nText) =>
  count === 0 ? undefined : count < TOP_GROUPS ? all : top;
const alertsCaption = computed(() => {
  const count = open.value?.by_alert.length ?? 0;
  const values = { count: formatCount(count) };
  return groupCaption(
    count,
    t("alerts.incidents.v8.insights.alertCount", values, count),
    t("alerts.incidents.v8.insights.topAlerts", values),
  );
});
const clustersCaption = computed(() => {
  const count = open.value?.by_cluster.length ?? 0;
  const values = { count: formatCount(count) };
  return groupCaption(
    count,
    t("alerts.incidents.v8.insights.clusterCount", values, count),
    t("alerts.incidents.v8.insights.topClusters", values),
  );
});
const emptyOr = (reason: I18nText) =>
  open.value?.total ? reason : t("alerts.incidents.v8.insights.noOpenIncidents");

const refresh = () => Promise.all([insights.refresh(), noisy.retry()]);
</script>
