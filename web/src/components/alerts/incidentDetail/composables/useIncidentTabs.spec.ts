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

import { beforeEach, describe, expect, it } from "vitest";
import { defineComponent, nextTick, ref } from "vue";
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { useIncidentTabs } from "./useIncidentTabs";

const mountTabs = () => {
  let tabs!: ReturnType<typeof useIncidentTabs>;
  mount(
    defineComponent({
      setup() {
        tabs = useIncidentTabs();
        return () => null;
      },
    }),
    { global: { plugins: [i18n, store] } },
  );
  return tabs;
};

describe("useIncidentTabs", () => {
  beforeEach(() => localStorage.clear());

  it("opens the AI analysis in the view its anchor names", () => {
    const { openTab, activeTab, analysisView } = mountTabs();
    openTab("incidentAnalysis", "report");
    expect([activeTab.value, analysisView.value]).toEqual(["incidentAnalysis", "report"]);
    openTab("incidentAnalysis");
    expect(analysisView.value).toBe("analysis");
  });

  it("carries the anchor to the tab, and forgets it when the user picks a tab", () => {
    const { openTab, onTabSelected, activeTab, tabAnchor } = mountTabs();
    openTab("alertTriggers", "alert-1");
    expect(tabAnchor.value).toBe("alert-1");
    onTabSelected("activity");
    expect([activeTab.value, tabAnchor.value]).toEqual(["activity", undefined]);
    onTabSelected("gone");
    expect(activeTab.value).toBe("activity");
  });

  it("goes back to the first tab, analysis view, for another incident", () => {
    const { openTab, openFirstTab, activeTab, analysisView } = mountTabs();
    openTab("incidentAnalysis", "report");
    openFirstTab();
    expect([activeTab.value, analysisView.value]).toEqual(["overview", "analysis"]);
  });

  it("leaves a tab this incident does not show, however it was opened", async () => {
    const { openTab, showOnly, activeTab } = mountTabs();
    const metrics = ref(true);
    const shown = showOnly((tab) => tab !== "serviceGraph" && (tab !== "metrics" || metrics.value));
    expect(shown.value).not.toContain("serviceGraph");

    openTab("serviceGraph");
    await nextTick();
    expect(activeTab.value).toBe("overview");

    openTab("metrics");
    metrics.value = false;
    await nextTick();
    expect(activeTab.value).toBe("overview");
  });

  it("keeps the order a drag made", () => {
    mountTabs().onTabReorder({ from: "logs", to: "overview" });
    expect(mountTabs().tabOrder.value[0]).toBe("logs");
  });
});
