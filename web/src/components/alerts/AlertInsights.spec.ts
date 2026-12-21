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

import { describe, expect, it, beforeEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { useEnterpriseUpgradeDialog } from "@/composables/useEnterpriseUpgradeDialog";
import analytics from "@/services/product_analytics";

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

const mockPush = vi.fn();
const mockReplace = vi.fn();
const routeState = vi.hoisted(() => ({
  route: { name: "alertInsights", params: {}, query: {} } as Record<string, any>,
}));
vi.mock("vue-router", async () => {
  const { reactive } = await import("vue");
  routeState.route = reactive(routeState.route);
  return {
    useRouter: () => ({ push: mockPush, replace: mockReplace, back: vi.fn() }),
    useRoute: () => routeState.route,
  };
});

vi.mock("@/services/alerts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      listByFolderId: vi.fn().mockResolvedValue({
        data: {
          list: [
            { alert_id: "a1", name: "TestAlert", folder_id: "default" },
            { alert_id: "a2", name: "OtherAlert", folder_id: "default" },
          ],
        },
      }),
    },
  });
});

vi.mock("@/composables/useAlertInsights", async () => {
  const { ref } = await import("vue");
  return {
    useAlertInsights: () => ({
      rangeFilters: ref(new Map()),
      showFailedOnly: ref(false),
      showSilencedOnly: ref(false),
      selectedAlertName: ref(null),
      addRangeFilter: vi.fn(),
      removeRangeFilter: vi.fn(),
      clearAllFilters: vi.fn(),
      getBaseFilters: vi.fn().mockReturnValue([]),
    }),
  };
});

vi.mock("@/utils/dashboard/convertDashboardSchemaVersion", () => ({
  convertDashboardSchemaVersion: vi.fn((v) => v),
}));

vi.mock("@/utils/alerts/insights-metrics.json", () => ({
  default: {
    dashboardId: "insights",
    tabs: [
      {
        tabId: "overview",
        panels: [
          {
            id: "p1",
            title: "Overview Panel",
            queries: [
              { query: "SELECT [WHERE_CLAUSE]", fields: { stream: "logs", stream_type: "logs" } },
            ],
          },
        ],
      },
    ],
  },
}));

vi.mock("@/aws-exports", () => ({
  default: { isEnterprise: "false" },
}));

import AlertInsights from "@/components/alerts/AlertInsights.vue";
import alertsService from "@/services/alerts";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";

async function mountComp(props: Record<string, any> = {}) {
  return mount(AlertInsights, {
    props,
    global: {
      plugins: [i18n, store],
      stubs: {
        RenderDashboardCharts: {
          template: '<div data-test="render-dashboard-stub"></div>',
          props: ["dashboardData", "currentTimeObj", "viewOnly"],
          emits: ["updated:dataZoom", "chart:contextmenu"],
        },
        dateTime: {
          template: '<div data-test="datetime-stub"></div>',
          props: ["defaultType", "defaultAbsoluteTime", "defaultRelativeTime"],
          emits: ["on:date-change", "on:timezone-change"],
        },
        AlertInsightsContextMenu: {
          template: '<div data-test="context-menu-stub"></div>',
          props: ["x", "y", "value", "panelTitle", "panelId"],
          emits: ["close", "filter", "edit-alert", "view-history"],
        },
      },
    },
  });
}

describe("AlertInsights - rendering", () => {
  beforeEach(() => vi.clearAllMocks());

  it("renders without errors", async () => {
    const w = await mountComp();
    await flushPromises();
    expect(w.exists()).toBe(true);
  });

  it("renders the back button", async () => {
    const w = await mountComp();
    expect(w.find('[data-test="alert-insights-back-btn"]').exists()).toBe(true);
  });

  it("renders the refresh button", async () => {
    const w = await mountComp();
    expect(w.find('[data-test="alert-insights-refresh-btn"]').exists()).toBe(true);
  });

  it("renders the tabs", async () => {
    const w = await mountComp();
    expect(w.find('[data-test="alert-insights-tabs"]').exists()).toBe(true);
  });

  it("renders the overview tab", async () => {
    const w = await mountComp();
    expect(w.find('[data-test="tab-overview"]').exists()).toBe(true);
  });

  it("omits the Frequency and Correlation tabs when isEnterprise is false", async () => {
    const w = await mountComp();
    expect(w.find('[data-test="tab-frequency"]').exists()).toBe(false);
    expect(w.find('[data-test="tab-correlation"]').exists()).toBe(false);
  });

  it("does not open the upgrade dialog or switch when a hidden tab is selected", async () => {
    const w = await mountComp();
    const { isOpen, close } = useEnterpriseUpgradeDialog();
    close();
    (w.vm as any).onTabsChange("frequency");
    expect(isOpen.value).toBe(false);
    expect((w.vm as any).currentTab).toBe("overview");
  });

  it("renders the quality tab", async () => {
    const w = await mountComp();
    expect(w.find('[data-test="tab-quality"]').exists()).toBe(true);
  });
});

describe("AlertInsights - initial state", () => {
  beforeEach(() => vi.clearAllMocks());

  it("starts on overview tab", async () => {
    const w = await mountComp();
    expect((w.vm as any).currentTab).toBe("overview");
  });

  it("has isLoading default to false after mount", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).isLoading).toBe(false);
  });

  it("has show default to true after mount", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).show).toBe(true);
  });

  it("selectedAlertForAction is null initially", async () => {
    const w = await mountComp();
    expect((w.vm as any).selectedAlertForAction).toBeNull();
  });
});

describe("AlertInsights - fetchAlerts on mount", () => {
  beforeEach(() => vi.clearAllMocks());

  it("calls alertsService.listByFolderId on mount", async () => {
    await mountComp();
    await flushPromises();
    expect(alertsService.listByFolderId).toHaveBeenCalled();
  });

  it("populates alertsList after mount", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).alertsList.length).toBeGreaterThan(0);
  });
});

describe("AlertInsights - goBack", () => {
  beforeEach(() => vi.clearAllMocks());

  it("calls router.push with alertList", async () => {
    const w = await mountComp();
    (w.vm as any).goBack();
    expect(mockPush).toHaveBeenCalledWith(expect.objectContaining({ name: "alertList" }));
  });

  it("clicking back button calls goBack", async () => {
    const w = await mountComp();
    await w.find('[data-test="alert-insights-back-btn"]').trigger("click");
    expect(mockPush).toHaveBeenCalled();
  });
});

describe("AlertInsights - formatFilterValue", () => {
  it("formats large number as date string", async () => {
    const w = await mountComp();
    const result = (w.vm as any).formatFilterValue(1700000000000000); // microseconds timestamp
    expect(typeof result).toBe("string");
    expect(result).not.toBe("1700000000000000");
  });

  it("formats small number as rounded integer string", async () => {
    const w = await mountComp();
    const result = (w.vm as any).formatFilterValue(42.7);
    expect(result).toBe((43).toLocaleString());
  });
});

describe("AlertInsights - hasActiveFilters", () => {
  it("returns false when no filters active", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).hasActiveFilters).toBeFalsy();
  });
});

describe("AlertInsights - updateDateTime", () => {
  it("updates timeRange on datetime change", async () => {
    const w = await mountComp();
    await flushPromises();
    const now = Date.now();
    (w.vm as any).updateDateTime({
      startTime: now - 3600000,
      endTime: now,
      relativeTimePeriod: "1h",
    });
    expect((w.vm as any).timeRange.__global.start_time).toBeInstanceOf(Date);
    expect((w.vm as any).timeRange.__global.end_time).toBeInstanceOf(Date);
  });

  it("sets dateTimeType to relative when relativeTimePeriod provided", async () => {
    const w = await mountComp();
    (w.vm as any).updateDateTime({
      startTime: Date.now() - 3600000,
      endTime: Date.now(),
      relativeTimePeriod: "6h",
    });
    expect((w.vm as any).dateTimeType).toBe("relative");
    expect((w.vm as any).relativeTime).toBe("6h");
  });

  it("sets dateTimeType to absolute when no relativeTimePeriod", async () => {
    const w = await mountComp();
    (w.vm as any).updateDateTime({
      startTime: Date.now() - 3600000,
      endTime: Date.now(),
    });
    expect((w.vm as any).dateTimeType).toBe("absolute");
  });
});

describe("AlertInsights - handleViewHistory", () => {
  beforeEach(() => vi.clearAllMocks());

  it("pushes to alertHistory route with alert_name", async () => {
    const w = await mountComp();
    (w.vm as any).handleViewHistory("MyAlert");
    expect(mockPush).toHaveBeenCalledWith({
      name: "alertHistory",
      query: { alert_name: "MyAlert" },
    });
  });
});

describe("AlertInsights - handleEditAlert", () => {
  beforeEach(() => vi.clearAllMocks());

  it("navigates to alertList with update action when alert found", async () => {
    const w = await mountComp();
    await flushPromises();
    await (w.vm as any).handleEditAlert("TestAlert");
    expect(mockPush).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "alertList",
        query: expect.objectContaining({ action: "update" }),
      }),
    );
  });
});

describe("AlertInsights - handleChartContextMenu", () => {
  it("shows context menu for valid alert panel", async () => {
    const w = await mountComp();
    await flushPromises();
    (w.vm as any).handleChartContextMenu({
      x: 100,
      y: 200,
      value: "TestAlert",
      panelId: "Panel_Alert_Frequency",
      panel: { title: "Alert Frequency" },
    });
    expect((w.vm as any).contextMenu.show).toBe(true);
    expect((w.vm as any).contextMenu.value).toBe("TestAlert");
  });

  it("does not show context menu for non-string value", async () => {
    const w = await mountComp();
    (w.vm as any).handleChartContextMenu({
      x: 100,
      y: 200,
      value: 42,
      panelId: "Panel_Alert_Frequency",
      panel: {},
    });
    expect((w.vm as any).contextMenu.show).toBe(false);
  });

  it("does not show context menu for unrecognized panel", async () => {
    const w = await mountComp();
    (w.vm as any).handleChartContextMenu({
      x: 100,
      y: 200,
      value: "TestAlert",
      panelId: "Panel_Unknown",
      panel: {},
    });
    expect((w.vm as any).contextMenu.show).toBe(false);
  });
});

describe("AlertInsights - filter toggle tooltips", () => {
  it.each([
    ["failed-only-toggle", "alerts.insights.filters.failedOnlyTooltip"],
    ["silenced-only-toggle", "alerts.insights.filters.silencedTooltip"],
  ])("renders the %s tooltip through the OSwitch tooltip slot", async (dataTest, key) => {
    const w = await mountComp();
    await flushPromises();
    const info = w.find(`[data-test="${dataTest}-info"]`);
    expect(info.exists()).toBe(true);
    const tooltip = info.findComponent(OTooltip);
    expect(tooltip.exists()).toBe(true);
    expect(tooltip.props("content")).toBe(i18n.global.t(key));
    expect(tooltip.props("content")).not.toBe(key);
  });
});

describe("AlertInsights - action buttons row", () => {
  it("action-buttons-row not visible when selectedAlertForAction is null", async () => {
    const w = await mountComp();
    await flushPromises();
    expect(w.find('[data-test="action-buttons-row"]').exists()).toBe(false);
  });

  it("action-buttons-row visible when selectedAlertForAction is set", async () => {
    const w = await mountComp();
    await flushPromises();
    (w.vm as any).selectedAlertForAction = "TestAlert";
    await w.vm.$nextTick();
    expect(w.find('[data-test="action-buttons-row"]').exists()).toBe(true);
  });
});

describe("AlertInsights - dashboardData loaded on mount", () => {
  it("dashboardData is set after mount", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).dashboardData).not.toBeNull();
  });
});

describe("AlertInsights - analytics", () => {
  beforeEach(() => vi.clearAllMocks());

  it("tracks a tab switch, a user time-range change and applied filters", async () => {
    const w = await mountComp();
    await flushPromises();
    vi.mocked(analytics.track).mockClear();
    (w.vm as any).onTabsChange("quality");
    (w.vm as any).updateDateTime({ startTime: 1, endTime: 2, userChangedValue: true });
    (w.vm as any).onDataZoom({ panelId: "p", start: 1, end: 2 });
    (w.vm as any).handleContextMenuFilter({
      panelId: "p",
      panelTitle: "t",
      operator: ">=",
      value: 3,
    });
    expect(vi.mocked(analytics.track).mock.calls).toEqual([
      ["alert_insights_tab_switched", { tab: "quality" }],
      ["alert_insights_time_range_changed", { type: "absolute" }],
      ["alert_insights_filter_applied", { source: "zoom" }],
      ["alert_insights_filter_applied", { source: "context_menu" }],
    ]);
  });

  it("does not track a hidden tab selection", async () => {
    const w = await mountComp();
    vi.mocked(analytics.track).mockClear();
    (w.vm as any).onTabsChange("frequency");
    expect(analytics.track).not.toHaveBeenCalled();
  });
});

describe("AlertInsights - a tab picked while the page is open", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    routeState.route.name = "alertInsights";
    routeState.route.query = {};
  });

  it("follows a new ?tab= and falls back to overview when it is dropped", async () => {
    const w = await mountComp();
    routeState.route.query = { tab: "quality" };
    await flushPromises();
    expect((w.vm as any).currentTab).toBe("quality");
    routeState.route.query = {};
    await flushPromises();
    expect((w.vm as any).currentTab).toBe("overview");
  });

  it("re-applies a repeat pick whose URL already names the tab, then drops the nonce", async () => {
    const w = await mountComp();
    routeState.route.query = { tab: "quality" };
    await flushPromises();
    (w.vm as any).onTabsChange("overview");
    expect((w.vm as any).currentTab).toBe("overview");
    routeState.route.query = { tab: "quality", palette_intent: "a" };
    await flushPromises();
    expect((w.vm as any).currentTab).toBe("quality");
    expect(mockReplace).toHaveBeenCalledWith({ query: { tab: "quality" } });
  });

  it("ignores a locked tab, an unknown one, and another page's query", async () => {
    const w = await mountComp();
    routeState.route.query = { tab: "quality" };
    await flushPromises();
    routeState.route.query = { tab: "frequency" };
    await flushPromises();
    expect((w.vm as any).currentTab).toBe("quality");
    routeState.route.query = { tab: "nope" };
    await flushPromises();
    expect((w.vm as any).currentTab).toBe("quality");
    routeState.route.name = "alertList";
    routeState.route.query = {};
    await flushPromises();
    expect((w.vm as any).currentTab).toBe("quality");
  });

  it("leaves another page's Command K query, nonce included, untouched", async () => {
    const w = await mountComp();
    mockReplace.mockClear();
    routeState.route.name = "alertList";
    routeState.route.query = { tab: "quality", palette_intent: "a" };
    await flushPromises();
    expect((w.vm as any).currentTab).toBe("overview");
    expect(mockReplace).not.toHaveBeenCalled();
  });
});
