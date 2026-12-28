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

import { computed, ref, watch } from "vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import {
  isIncidentTab,
  loadIncidentTabOrder,
  reorderIncidentTabs,
  saveIncidentTabOrder,
  type AnalysisView,
  type IncidentTab,
  type IncidentTabMove,
} from "../incidentTabs";

/** The page's tabs: their order, the open one, and the item or view it opened at. */
export function useIncidentTabs() {
  const { t } = useI18nTyped();

  const tabOrder = ref<IncidentTab[]>(loadIncidentTabOrder());
  const activeTab = ref<IncidentTab>(tabOrder.value[0]);
  const analysisView = ref<AnalysisView>("analysis");
  const tabAnchor = ref<string>();

  const tabLabels = computed<Record<IncidentTab, I18nText>>(() => ({
    overview: t("alerts.insights.tabs.overview"),
    incidentAnalysis: t("alerts.incidents.aiAnalysis.column"),
    alertTriggers: t("alerts.header"),
    activity: t("alerts.incidents.activityTab"),
    serviceGraph: t("alerts.incidents.map.serviceMapTab"),
    logs: t("common.logs"),
    metrics: t("search.metrics"),
    traces: t("menu.traces"),
  }));

  /** Opens a tab at one of its items; for the AI analysis the anchor is its view. */
  const openTab = (tab: IncidentTab, anchor?: string) => {
    if (tab === "incidentAnalysis") {
      analysisView.value = anchor === "report" ? "report" : "analysis";
    }
    tabAnchor.value = anchor;
    activeTab.value = tab;
  };

  /** Another incident starts on the first tab, whatever the last one was left at. */
  const openFirstTab = () => {
    analysisView.value = "analysis";
    openTab(tabOrder.value[0]);
  };

  const onTabSelected = (tab: unknown) => {
    if (!isIncidentTab(tab)) return;
    tabAnchor.value = undefined;
    activeTab.value = tab;
  };

  const onTabReorder = (move: IncidentTabMove) => {
    const order = reorderIncidentTabs(tabOrder.value, move);
    if (!order) return;
    tabOrder.value = order;
    saveIncidentTabOrder(order);
  };

  /** The tabs this incident shows, in order; an open tab that isn't among them gives way. */
  const showOnly = (isShown: (tab: IncidentTab) => boolean) => {
    const shownTabs = computed(() => tabOrder.value.filter(isShown));
    watch(
      [shownTabs, activeTab],
      ([tabs, open]) => {
        if (!tabs.includes(open)) activeTab.value = tabs[0];
      },
      { immediate: true },
    );
    return shownTabs;
  };

  return {
    tabOrder,
    activeTab,
    analysisView,
    tabAnchor,
    tabLabels,
    openTab,
    openFirstTab,
    onTabSelected,
    onTabReorder,
    showOnly,
  };
}
