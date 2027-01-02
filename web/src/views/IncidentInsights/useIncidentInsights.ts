// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { computed, type Ref } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useStore } from "vuex";
import { keepSameOrg } from "@/components/autoobserve/live/liveModel";
import { httpStatus } from "@/services/alert_calibration";
import type { IncidentInsightsDays } from "@/services/incidentInsights";
import { incidentInsightsQuery, incidentLabelsQuery } from "@/services/incidentInsights.queries";
import { deliveryAnalyticsQuery } from "@/services/oncall.queries";
import { licenseDeniedFeatures } from "@/utils/featureGate";

export type InsightsPageState = "loading" | "locked" | "refused" | "failed" | "ready";

/** The reads behind the Insights page and what each one lets it show. */
export function useIncidentInsights(org: Ref<string>, days: Ref<IncidentInsightsDays>) {
  const store = useStore();

  // Open counts do not depend on the range, so a new range keeps them while its trends load.
  const insights = useQuery(() => ({
    ...incidentInsightsQuery(org.value, days.value),
    enabled: !!org.value,
    placeholderData: keepSameOrg(org.value),
  }));
  const data = computed(() => insights.data.value);
  const trendsLoading = computed(() => !data.value || insights.isPlaceholderData.value);

  const lockedFeatures = computed(() => licenseDeniedFeatures(insights.error.value));
  const state = computed<InsightsPageState>(() => {
    if (lockedFeatures.value) return "locked";
    if (httpStatus(insights.error.value) === 403) return "refused";
    if (data.value) return "ready";
    return insights.isError.value ? "failed" : "loading";
  });
  /** The numbers on screen are older than the last try. */
  const stale = computed(() => state.value === "ready" && insights.isError.value);

  const oncall = computed(() => store.state.zoConfig?.oncall_enabled === true);
  const pages = useQuery(() => ({
    ...deliveryAnalyticsQuery(org.value, data.value?.from ?? 0, data.value?.to ?? 0),
    enabled: oncall.value && !trendsLoading.value,
    placeholderData: keepSameOrg(org.value),
  }));
  /** A deployment or a role without on-call has no such number, so it is left out, not shown empty. */
  const pagesHidden = computed(
    () => !oncall.value || [403, 404].includes(httpStatus(pages.error.value) ?? 0),
  );
  const pagesFailed = computed(() => !pagesHidden.value && pages.isError.value);
  const pagesLoading = computed(
    () => trendsLoading.value || (!pagesFailed.value && !pages.data.value),
  );

  // Only names the label behind each cluster; without it the clusters are counted but not linked.
  const labels = useQuery(() => ({
    ...incidentLabelsQuery(org.value, ["open", "acknowledged"]),
    enabled: !!data.value?.open.by_cluster.length,
  }));

  const loadedAt = computed(() => insights.dataUpdatedAt.value || null);
  const fetching = computed(() => insights.isFetching.value || pages.isFetching.value);
  const refresh = async () => {
    const range = [data.value?.from, data.value?.to].join();
    await insights.refetch();
    // A new window is a new key and loads by itself; the same one has to be asked again.
    const sameWindow = range === [data.value?.from, data.value?.to].join();
    if (oncall.value && data.value && sameWindow) await pages.refetch();
  };

  return {
    data,
    state,
    stale,
    lockedFeatures,
    trendsLoading,
    pages: pages.data,
    pagesHidden,
    pagesFailed,
    pagesLoading,
    labels: computed(() => labels.data.value?.labels),
    loadedAt,
    fetching,
    refresh,
  };
}
