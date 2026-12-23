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

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import { qLayoutInjections } from "@/test/unit/helpers/layout-injections";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { ALERT_LIST_ALL_FOLDERS, ALERT_LIST_ALL_STATES } from "@/utils/alerts/alertListLink";
import i18n from "@/locales";

// ── Mock data ───────────────────────────────────────────────────────────────

const mockSummaryData = {
  streams: {
    num_streams: 5,
    total_records: 10000,
    total_compressed_size: 500,
    total_storage_size: 2000,
    total_index_size: 100,
  },
  alerts: {
    num_realtime: 2,
    num_scheduled: 3,
    trigger_status: { healthy: 4, failed: 1, warning: 0 },
  },
  pipelines: {
    num_realtime: 1,
    num_scheduled: 2,
    trigger_status: { healthy: 2, failed: 1, warning: 0 },
  },
  total_dashboards: 4,
  total_functions: 3,
};

const mockEmptySummaryData = {
  streams: {
    num_streams: 0,
    total_records: 0,
    total_compressed_size: 0,
    total_storage_size: 0,
    total_index_size: 0,
  },
  alerts: {
    num_realtime: 0,
    num_scheduled: 0,
    trigger_status: { healthy: 0, failed: 0, warning: 0 },
  },
  pipelines: {
    num_realtime: 0,
    num_scheduled: 0,
    trigger_status: { healthy: 0, failed: 0, warning: 0 },
  },
  total_dashboards: 0,
  total_functions: 0,
};

// ── Module mocks (hoisted by Vitest) ────────────────────────────────────────

vi.mock("@/services/organizations", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      get_organization_summary: vi.fn(),
    },
  });
});

vi.mock("@/aws-exports", () => ({
  default: {
    isCloud: "false",
    isEnterprise: "false",
  },
}));

vi.mock("@/utils/zincutils", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    formatSizeFromMB: vi.fn((sizeInMB: unknown) => `${sizeInMB} MB`),
    getImageURL: vi.fn((path: string) => `/mock-assets/${path}`),
  };
});

// Mock Toast
const mockNotifyDismiss = vi.fn();
const mockNotify = vi.fn().mockReturnValue(mockNotifyDismiss);

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: any[]) => mockNotify(...args),
}));

// ── Import component under test (after all mocks) ───────────────────────────

import orgService from "@/services/organizations";
import { queryClient } from "@/composables/query/queryClient";
import { fullConfigLoad } from "@/composables/useFullConfigLoad";
import UsageTab from "./UsageTab.vue";

// ── Mount factory ───────────────────────────────────────────────────────────

function mountUsageTab() {
  return mount(UsageTab, {
    global: {
      plugins: [store, router, i18n],
      stubs: {
        WebinarBanner: true,
        TrialPeriod: true,
        LicensePeriod: true,
        UsageReportBanner: true,
        DatabaseDeprecationBanner: true,
        HomeViewSkeleton: {
          template: '<div data-test="usage-tab-loading-skeleton">Loading skeleton</div>',
        },
        CustomChartRenderer: {
          template: '<div data-test="usage-tab-custom-chart-renderer"></div>',
          props: ["data"],
        },
        OButton: {
          template: '<button data-test="usage-tab-o-button"><slot /></button>',
          props: ["variant", "size", "ariaLabel", "title"],
        },
        OSeparator: {
          template: '<div data-test="usage-tab-o-separator"></div>',
          props: ["vertical"],
        },
        "router-link": {
          template: '<a data-test="usage-tab-router-link"><slot /></a>',
          props: ["to", "exact"],
        },
        OIcon: {
          template: '<span class="OIcon-stub"></span>',
          props: ["name", "size"],
        },
      },
      provide: {
        ...qLayoutInjections(),
      },
    },
  });
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe("UsageTab", () => {
  let wrapper: VueWrapper;

  it("switches to the meta org before Renew license opens the license page", async () => {
    const { zoConfig, organizations } = store.state;
    store.state.zoConfig = { ...zoConfig, meta_org: "_meta" };
    store.state.organizations = [{ id: 7, identifier: "_meta", name: "_meta" }];
    const dispatch = vi.spyOn(store, "dispatch").mockResolvedValue(undefined);
    const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
    wrapper = mountUsageTab();
    await flushPromises();

    wrapper.findComponent({ name: "LicensePeriod" }).vm.$emit("renew");

    expect(dispatch).toHaveBeenCalledWith(
      "setSelectedOrganization",
      expect.objectContaining({ identifier: "_meta" }),
    );
    expect(push).toHaveBeenCalledWith({
      name: "license",
      query: { org_identifier: "_meta" },
    });
    dispatch.mockRestore();
    push.mockRestore();
    store.state.zoConfig = zoConfig;
    store.state.organizations = organizations;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // Re-apply mocks that vi.clearAllMocks() strips
    mockNotify.mockReturnValue(mockNotifyDismiss);
    // Default: API returns populated summary data
    vi.mocked(orgService.get_organization_summary).mockResolvedValue({
      data: mockSummaryData,
    });
    // Prevent requestAnimationFrame from firing callbacks so animated
    // counters stay at 0 and the || fallback uses summary values.
    window.requestAnimationFrame = vi.fn(() => 1) as any;
    window.cancelAnimationFrame = vi.fn() as any;
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  // ── initial render ──────────────────────────────────────────────────────

  describe("initial render", () => {
    it("should render without errors", async () => {
      wrapper = mountUsageTab();
      await flushPromises();
      expect(wrapper.exists()).toBe(true);
    });
  });

  // ── loading state ───────────────────────────────────────────────────────

  describe("loading state", () => {
    it("should show loading skeleton while summary is being fetched", async () => {
      // Defer promise resolution so isLoadingSummary stays true
      let resolvePromise: (value: any) => void;
      vi.mocked(orgService.get_organization_summary).mockReturnValueOnce(
        new Promise((resolve) => {
          resolvePromise = resolve;
        }),
      );

      wrapper = mountUsageTab();
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-test="usage-tab-loading-skeleton"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="usage-tab-loading-skeleton"]').text()).toBe(
        "Loading skeleton",
      );

      // Resolve and clean up
      resolvePromise!({ data: mockSummaryData });
      await flushPromises();
    });

    it("should hide the skeleton once loading completes", async () => {
      wrapper = mountUsageTab();
      await flushPromises();
      expect(wrapper.find('[data-test="usage-tab-loading-skeleton"]').exists()).toBe(false);
    });
  });

  // ── empty state ─────────────────────────────────────────────────────────

  describe("empty state", () => {
    it("should show no-data panel when API returns all zero counts", async () => {
      vi.mocked(orgService.get_organization_summary).mockResolvedValueOnce({
        data: mockEmptySummaryData,
      });

      wrapper = mountUsageTab();
      await flushPromises();

      expect(wrapper.find('[data-test="home-usage-tab-no-data"]').exists()).toBe(true);
    });

    it("should show the noData message text in empty state", async () => {
      vi.mocked(orgService.get_organization_summary).mockResolvedValueOnce({
        data: mockEmptySummaryData,
      });

      wrapper = mountUsageTab();
      await flushPromises();

      const panel = wrapper.find('[data-test="home-usage-tab-no-data"]');
      expect(panel.exists()).toBe(true);
      expect(panel.text()).toContain("No data ingested yet");
      expect(panel.text()).toContain("This organization hasn't received any data");
    });

    it("should show the no-data panel when the org's only streams are ones O2 writes itself", async () => {
      vi.mocked(orgService.get_organization_summary).mockResolvedValueOnce({
        data: {
          ...mockEmptySummaryData,
          streams: { ...mockEmptySummaryData.streams, num_streams: 1, num_user_streams: 0 },
        },
      });

      wrapper = mountUsageTab();
      await flushPromises();

      expect(wrapper.find('[data-test="home-usage-tab-no-data"]').exists()).toBe(true);
    });

    it("should show the summary once the org has a user data stream", async () => {
      vi.mocked(orgService.get_organization_summary).mockResolvedValueOnce({
        data: {
          ...mockEmptySummaryData,
          streams: { ...mockEmptySummaryData.streams, num_streams: 2, num_user_streams: 1 },
        },
      });

      wrapper = mountUsageTab();
      await flushPromises();

      expect(wrapper.find('[data-test="home-usage-tab-no-data"]').exists()).toBe(false);
    });
  });

  // ── data with summary ───────────────────────────────────────────────────

  describe("when summary data is loaded", () => {
    beforeEach(async () => {
      wrapper = mountUsageTab();
      await flushPromises();
    });

    it("should render the streams overview section", () => {
      // The streams section renders the KPI tile row carrying the streams count
      expect(wrapper.find('[data-test="home-usage-tab-streams-count"]').exists()).toBe(true);
    });

    it("should render streams count tile", () => {
      const tile = wrapper.find('[data-test="home-usage-tab-streams-count"]');
      expect(tile.exists()).toBe(true);
      expect(tile.text()).toBe("5");
    });

    it("should render events count tile", () => {
      const tile = wrapper.find('[data-test="home-usage-tab-events-count"]');
      expect(tile.exists()).toBe(true);
      // formatEventCount(10000) -> "10,000" (falls back to summary.doc_count)
      expect(tile.text()).toBe("10,000");
    });

    it("should render ingested data size tile", () => {
      const tile = wrapper.find('[data-test="home-usage-tab-ingested-size"]');
      expect(tile.exists()).toBe(true);
      // fallback: summary.value.ingested_data = formatSizeFromMB(2000) -> "2000 MB"
      expect(tile.text()).toBe("2000 MB");
    });

    it("should render the functions tile", () => {
      const tile = wrapper.find('[data-test="home-usage-tab-functions-count"]');
      expect(tile.exists()).toBe(true);
      expect(tile.text()).toBe("3");
    });

    it("should render the dashboards tile", () => {
      const tile = wrapper.find('[data-test="home-usage-tab-dashboards-count"]');
      expect(tile.exists()).toBe(true);
      expect(tile.text()).toBe("4");
    });

    it("should render the alerts overview section", () => {
      const section = wrapper.find('[aria-label="Alerts overview section"]');
      expect(section.exists()).toBe(true);
    });

    it("should render the pipelines overview section", () => {
      const section = wrapper.find('[aria-label="Pipelines overview section"]');
      expect(section.exists()).toBe(true);
    });

    it("should render the CustomChartRenderer for alerts", () => {
      expect(wrapper.findAll('[data-test="usage-tab-custom-chart-renderer"]').length).toBe(2);
    });

    it("should show scheduled and real-time alert counts", () => {
      const section = wrapper.find('[aria-label="Alerts overview section"]');
      // animated counts are 0, so fallback to summary values
      expect(section.find('[data-test="home-usage-tab-scheduled-alerts-count"]').text()).toBe("3");
      expect(section.find('[data-test="home-usage-tab-rt-alerts-count"]').text()).toBe("2");
    });

    it("should show scheduled and real-time pipeline counts", () => {
      const section = wrapper.find('[aria-label="Pipelines overview section"]');
      // animated counts are 0, so fallback to summary values
      expect(section.find('[data-test="home-usage-tab-scheduled-pipelines-count"]').text()).toBe(
        "2",
      );
      expect(section.find('[data-test="home-usage-tab-rt-pipelines-count"]').text()).toBe("1");
    });

    it("should not show the empty-state panel when data exists", () => {
      expect(wrapper.find('[data-test="home-usage-tab-no-data"]').exists()).toBe(false);
    });
  });

  // ── non-cloud feature tiles ─────────────────────────────────────────────
  // These tiles are gated by v-if="config.isCloud == 'false'" in the template.
  // The default mock sets isCloud: "false", so they are always rendered.
  // Testing cloud-mode (where they are hidden) requires a separate spec file
  // because vi.mock("@/aws-exports") is hoisted and cannot be changed per test.

  describe("non-cloud feature tiles", () => {
    beforeEach(async () => {
      wrapper = mountUsageTab();
      await flushPromises();
    });

    it("should render compressed data size tile when isCloud is false", () => {
      const tile = wrapper.find('[data-test="home-usage-tab-compressed-size"]');
      expect(tile.exists()).toBe(true);
      expect(tile.text()).toBe("500 MB");
    });

    it("should render index size tile when isCloud is false", () => {
      const tile = wrapper.find('[data-test="home-usage-tab-index-size"]');
      expect(tile.exists()).toBe(true);
      expect(tile.text()).toBe("100 MB");
    });
  });

  // ── API call behavior ───────────────────────────────────────────────────

  describe("API calls", () => {
    it("should call get_organization_summary on mount with the org identifier", async () => {
      wrapper = mountUsageTab();
      await flushPromises();

      expect(orgService.get_organization_summary).toHaveBeenCalledTimes(1);
      expect(orgService.get_organization_summary).toHaveBeenCalledWith("default");
    });

    it("marks the org's full config loaded after the mount-time config refresh", async () => {
      fullConfigLoad.loadedOrg = "";
      const fetchSpy = vi.spyOn(queryClient, "fetchQuery").mockResolvedValue({ version: "v1" });
      try {
        wrapper = mountUsageTab();
        await flushPromises();

        expect(fullConfigLoad.loadedOrg).toBe("default");
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it("leaves the full config unmarked when the mount-time config refresh fails", async () => {
      fullConfigLoad.loadedOrg = "";
      const fetchSpy = vi.spyOn(queryClient, "fetchQuery").mockRejectedValue(new Error("down"));
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        wrapper = mountUsageTab();
        await flushPromises();

        expect(fullConfigLoad.loadedOrg).toBe("");
      } finally {
        fetchSpy.mockRestore();
        logSpy.mockRestore();
      }
    });

    it("should show a loading notification while fetching", async () => {
      wrapper = mountUsageTab();
      await flushPromises();

      expect(mockNotify).toHaveBeenCalledWith({
        variant: "loading",
        message: "Please wait while loading summary...",
        timeout: 0,
      });
      // The returned dismiss function should have been called
      expect(mockNotifyDismiss).toHaveBeenCalled();
    });

    it("should re-fetch summary when the org identifier changes", async () => {
      wrapper = mountUsageTab();
      await flushPromises();

      expect(orgService.get_organization_summary).toHaveBeenCalledTimes(1);

      // Change the org identifier in the store
      store.state.selectedOrganization.identifier = "new-org";
      await flushPromises();

      expect(orgService.get_organization_summary).toHaveBeenCalledTimes(2);
      expect(orgService.get_organization_summary).toHaveBeenLastCalledWith("new-org");
    });

    it("should re-fetch when org changes and summary was previously empty", async () => {
      // First, load with empty summary
      vi.mocked(orgService.get_organization_summary).mockResolvedValueOnce({
        data: mockEmptySummaryData,
      });

      wrapper = mountUsageTab();
      await flushPromises();

      expect(orgService.get_organization_summary).toHaveBeenCalledTimes(1);

      // Change org — even though summary is not populated, it should re-fetch
      store.state.selectedOrganization.identifier = "next-org";
      await flushPromises();

      // The watcher condition also triggers when Object.keys(summary.value).length === 0
      // In empty state, summary.value is set to {} so it should re-fetch
      expect(orgService.get_organization_summary).toHaveBeenCalledTimes(2);
    });

    it("should handle API errors gracefully", async () => {
      vi.mocked(orgService.get_organization_summary).mockRejectedValueOnce(
        new Error("Network failure"),
      );

      wrapper = mountUsageTab();
      await flushPromises();

      // After error, the component should not crash; isLoadingSummary should be false
      expect((wrapper.vm as any).isLoadingSummary).toBe(false);
      // Error notification should have been shown
      expect(mockNotify).toHaveBeenCalledWith({
        variant: "error",
        message: "Error while pulling summary.",
      });
    });

    it("should handle null/undefined values in response data", async () => {
      vi.mocked(orgService.get_organization_summary).mockResolvedValueOnce({
        data: {
          streams: {
            num_streams: null,
            total_storage_size: null,
            total_records: null,
          },
          pipelines: null,
          alerts: null,
          total_dashboards: null,
          total_functions: null,
        },
      });

      wrapper = mountUsageTab();
      await flushPromises();

      // Should not crash and should treat nulls as zeros
      expect((wrapper.vm as any).summary.streams_count).toBe(0);
      expect((wrapper.vm as any).summary.scheduled_pipelines).toBe(0);
      expect((wrapper.vm as any).summary.rt_pipelines).toBe(0);
    });

    it("should handle malformed API response with missing data", async () => {
      vi.mocked(orgService.get_organization_summary).mockResolvedValueOnce({
        data: null,
      } as any);

      wrapper = mountUsageTab();
      await flushPromises();

      // Should not crash
      expect(wrapper.exists()).toBe(true);
    });
  });
  describe("explore links under a license lock", () => {
    let originalZoConfig: Record<string, unknown>;

    beforeEach(() => {
      originalZoConfig = { ...store.state.zoConfig };
    });

    afterEach(() => {
      store.commit("setConfig", originalZoConfig);
    });

    const link = (signal: string) => wrapper.find(`[data-test="home-usage-tab-explore-${signal}"]`);

    it("keeps a locked row a link and swaps its chevron for a gold lock", async () => {
      wrapper = mountUsageTab();
      await flushPromises();
      // the tab refreshes /config on mount, so the license state lands after it
      store.commit("setConfig", { ...store.state.zoConfig, features: { metrics: "locked" } });
      await flushPromises();

      expect(link("metrics").element.tagName).toBe("A");
      expect(link("metrics").attributes("aria-disabled")).toBeUndefined();
      expect(wrapper.find('[data-test="home-usage-tab-explore-metrics-lock"]').exists()).toBe(true);
      expect(link("metrics").find(".sr-only").text()).toContain("Locked: needs");
      expect(link("logs").element.tagName).toBe("A");
      expect(wrapper.find('[data-test="home-usage-tab-explore-logs-lock"]').exists()).toBe(false);
    });

    it("locks the Alerts view button with the reason as its label", async () => {
      wrapper = mountUsageTab();
      await flushPromises();
      store.commit("setConfig", { ...store.state.zoConfig, features: { alerts: "locked" } });
      await flushPromises();

      const btn = wrapper.findComponent('[data-test="home-usage-tab-view-alerts-btn"]');
      expect(String(btn.props("ariaLabel"))).toContain("Locked: needs");
    });

    it("opens every alert in every folder from the Alerts view button, as its counts do", async () => {
      wrapper = mountUsageTab();
      await flushPromises();
      const alertLinks = wrapper
        .findAllComponents('[data-test="usage-tab-router-link"]')
        .map((l) => l.props("to"))
        .filter((to: any) => to?.name === "alertList");
      expect(alertLinks).toEqual([
        expect.objectContaining({
          query: expect.objectContaining({
            state: ALERT_LIST_ALL_STATES,
            all_folders: ALERT_LIST_ALL_FOLDERS,
          }),
        }),
      ]);
    });

    it("renders every signal as a link when none is locked", async () => {
      wrapper = mountUsageTab();
      await flushPromises();

      for (const signal of ["logs", "traces", "metrics"]) {
        expect(link(signal).element.tagName).toBe("A");
      }
      const icons = wrapper.findAllComponents(".OIcon-stub").map((i) => i.props("name"));
      expect(icons).not.toContain("lock");
    });

    it("hides the rows that custom_hide_menus hides in the left nav", async () => {
      wrapper = mountUsageTab();
      await flushPromises();
      const signals = ["traces", "metrics", "rum", "incidents"];
      for (const signal of signals) expect(link(signal).exists()).toBe(true);

      store.commit("setConfig", {
        ...store.state.zoConfig,
        custom_hide_menus: "traces,metrics,rum,incidentList,dashboards",
      });
      await flushPromises();

      for (const signal of signals) expect(link(signal).exists()).toBe(false);
      expect(wrapper.find('[data-test="home-usage-tab-dashboards-card"]').exists()).toBe(false);
      expect(link("logs").exists()).toBe(true);
    });

    it("hides Incidents when the backend reports the incidents feature as hidden", async () => {
      wrapper = mountUsageTab();
      await flushPromises();
      expect(link("incidents").exists()).toBe(true);

      store.commit("setConfig", {
        ...store.state.zoConfig,
        custom_hide_menus: "incidents",
        features: { incidents: "hidden" },
      });
      await flushPromises();

      expect(link("incidents").exists()).toBe(false);
      expect(link("logs").exists()).toBe(true);
    });

    it("hides Functions and the Pipelines button when the Pipeline rail entry is hidden", async () => {
      wrapper = mountUsageTab();
      await flushPromises();
      const functions = () => wrapper.find('[data-test="home-usage-tab-functions-card"]');
      const pipelinesBtn = () => wrapper.find('[data-test="home-usage-tab-view-pipelines-btn"]');
      expect(functions().exists()).toBe(true);
      expect(pipelinesBtn().exists()).toBe(true);

      store.commit("setConfig", { ...store.state.zoConfig, custom_hide_menus: "pipeline" });
      await flushPromises();

      expect(functions().exists()).toBe(false);
      expect(pipelinesBtn().exists()).toBe(false);
    });
  });

  describe("summary failure with the empty-data flag on", () => {
    let originalZoConfig: Record<string, unknown>;

    beforeEach(() => {
      originalZoConfig = { ...store.state.zoConfig };
      store.commit("setConfig", { ...originalZoConfig, restricted_routes_on_empty_data: true });
    });

    afterEach(() => {
      store.commit("setConfig", originalZoConfig);
    });

    it("should show the load-error state with Retry instead of the populated layout", async () => {
      vi.mocked(orgService.get_organization_summary).mockRejectedValueOnce(
        new Error("Network failure"),
      );

      wrapper = mountUsageTab();
      await flushPromises();

      expect(wrapper.find('[data-test="usage-load-error-empty-state"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="home-usage-tab-no-data"]').exists()).toBe(false);
      expect(wrapper.text()).toContain("Retry");
    });

    it("should raise neither the loading toast nor the error toast", async () => {
      vi.mocked(orgService.get_organization_summary).mockRejectedValueOnce(
        new Error("Network failure"),
      );

      wrapper = mountUsageTab();
      await flushPromises();

      expect(mockNotify).not.toHaveBeenCalled();
    });

    it("should load the summary again when Retry is clicked", async () => {
      vi.mocked(orgService.get_organization_summary).mockRejectedValueOnce(
        new Error("Network failure"),
      );
      wrapper = mountUsageTab();
      await flushPromises();

      await wrapper.find('[data-test="usage-load-error-empty-state"] button').trigger("click");
      await flushPromises();

      expect(orgService.get_organization_summary).toHaveBeenCalledTimes(2);
      expect(wrapper.find('[data-test="usage-load-error-empty-state"]').exists()).toBe(false);
    });
  });

  describe("summary failure with the empty-data flag off", () => {
    it("should keep today's loading toast and error toast", async () => {
      vi.mocked(orgService.get_organization_summary).mockRejectedValueOnce(
        new Error("Network failure"),
      );

      wrapper = mountUsageTab();
      await flushPromises();

      expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ variant: "loading" }));
      expect(mockNotify).toHaveBeenCalledWith({
        variant: "error",
        message: "Error while pulling summary.",
      });
      expect(wrapper.find('[data-test="usage-load-error-empty-state"]').exists()).toBe(false);
    });
  });
});
