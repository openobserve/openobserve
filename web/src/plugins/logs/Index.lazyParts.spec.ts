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

import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";

import Index from "@/plugins/logs/Index.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
vi.mock("@/stores", async () => {
  const { default: store } = await import("@/test/unit/helpers/store");
  return { default: store };
});
import router from "@/test/unit/helpers/router";
import { createRouter, createMemoryHistory } from "vue-router";
import { searchState } from "@/composables/useLogs/searchState";

const loads = vi.hoisted(() => ({ firstData: 0, visualizeMounts: 0, anomalyBanner: 0 }));

vi.mock("@/plugins/logs/VisualizeLogsQuery.vue", () => ({
  __esModule: true,
  default: {
    name: "VisualizeLogsQuery",
    props: ["visualizeChartData"],
    mounted() {
      loads.visualizeMounts++;
    },
    template: '<div data-test="visualize-stub" />',
  },
}));

vi.mock("@/components/ingestion/FirstDataPanel.vue", () => {
  loads.firstData++;
  return {
    __esModule: true,
    default: {
      name: "FirstDataPanel",
      template: '<div data-test="first-data-stub"><slot layout="status" /></div>',
    },
  };
});

vi.mock("@/plugins/logs/LogsErrorState.vue", () => ({
  __esModule: true,
  default: {
    name: "LogsErrorState",
    props: ["errorMsg"],
    template: '<div data-test="error-state-stub">{{ errorMsg }}</div>',
  },
}));

vi.mock("@/components/alerts/AnomalyOriginBanner.vue", () => {
  loads.anomalyBanner++;
  return {
    __esModule: true,
    default: { name: "AnomalyOriginBanner", template: "<div />" },
  };
});

vi.mock("@/composables/useLogs/usePatterns", () => ({
  default: () => ({
    extractPatterns: vi.fn().mockResolvedValue(undefined),
    patternsState: { value: { patterns: null, loading: false, error: null, lastQuery: null } },
  }),
  patternsState: { value: { patterns: null, loading: false, error: null, lastQuery: null } },
}));

// Read before any test mounts the page: a static import would already have loaded it.
const firstDataLoadedWithPage = loads.firstData;
const anomalyBannerLoadedWithPage = loads.anomalyBanner;

const node = document.createElement("div");
node.setAttribute("id", "app");
document.body.appendChild(node);

const mountIndex = async () => {
  (store.state as any).logs = { isInitialized: true, logs: {} };
  vi.spyOn(store, "dispatch").mockResolvedValue(undefined as any);
  const wrapper: any = mount(Index, {
    attachTo: "#app",
    global: { provide: { store }, plugins: [i18n, router] },
  });
  await flushPromises();
  return wrapper;
};

const setStreams = async (wrapper: any, streamLists: { label: string; value: string }[]) => {
  const { searchObj } = wrapper.vm;
  searchObj.meta.logsVisualizeToggle = "logs";
  searchObj.data.stream.streamType = "logs";
  searchObj.data.stream.streamLists = streamLists;
  searchObj.data.stream.selectedStream = [];
  searchObj.loadingStream = false;
  searchObj.loading = false;
  await flushPromises();
  await vi.dynamicImportSettled();
  await flushPromises();
};

describe("Logs Index: parts that load on first use", { timeout: 30000 }, () => {
  let wrapper: any;

  beforeEach(async () => {
    wrapper = await mountIndex();
  });

  afterEach(() => {
    wrapper.unmount();
    vi.restoreAllMocks();
  });

  it("does not load the first-data panel with the page", () => {
    expect(firstDataLoadedWithPage).toBe(0);
  });

  it("does not show the first-data panel for an org that has log streams", async () => {
    await setStreams(wrapper, [{ label: "app_logs", value: "app_logs" }]);

    expect(wrapper.find('[data-test="first-data-stub"]').exists()).toBe(false);
  });

  it("loads the first-data panel with its empty-org state when the org has no streams", async () => {
    await setStreams(wrapper, []);

    expect(wrapper.find('[data-test="first-data-stub"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="logs-search-no-streams-in-org-text"]').exists()).toBe(true);
  });

  it("does not load the anomaly banner on a page not opened from an anomaly link", async () => {
    await vi.dynamicImportSettled();
    expect(anomalyBannerLoadedWithPage).toBe(0);
    expect(loads.anomalyBanner).toBe(0);
    expect(wrapper.find('[data-test="logs-anomaly-origin-banner"]').exists()).toBe(false);
  });

  it("shows the error view when a search fails", async () => {
    await setStreams(wrapper, [{ label: "app_logs", value: "app_logs" }]);
    const { searchObj } = wrapper.vm;
    searchObj.data.stream.selectedStream = ["app_logs"];
    searchObj.data.errorMsg = "Search field not found: nosuchfield";
    await flushPromises();
    await vi.dynamicImportSettled();
    await flushPromises();

    const panel = wrapper.find('[data-test="logs-search-error-state"]');
    expect(panel.find('[data-test="error-state-stub"]').text()).toBe(
      "Search field not found: nosuchfield",
    );
  });

  describe("Visualize view", () => {
    const visualize = () => wrapper.findComponent({ name: "VisualizeLogsQuery" });

    it("is not mounted while the page shows Search", async () => {
      await setStreams(wrapper, [{ label: "app_logs", value: "app_logs" }]);

      expect(visualize().exists()).toBe(false);
    });

    it("mounts on first Visualize and stays mounted with its query and chart after Search and back", async () => {
      const { searchObj } = wrapper.vm;
      loads.visualizeMounts = 0;
      searchObj.data.query = "level = 'error'";
      searchObj.meta.logsVisualizeToggle = "visualize";
      await flushPromises();
      await vi.dynamicImportSettled();
      await flushPromises();
      expect(visualize().exists()).toBe(true);
      const chart = { queries: [{ query: "SELECT histogram(_timestamp) FROM app_logs" }] };
      wrapper.vm.visualizeChartData = chart;
      await flushPromises();

      searchObj.meta.logsVisualizeToggle = "logs";
      await flushPromises();
      expect(visualize().exists()).toBe(true);
      expect(visualize().element.parentElement?.style.display).toBe("none");

      searchObj.meta.logsVisualizeToggle = "visualize";
      await flushPromises();
      expect(loads.visualizeMounts).toBe(1);
      expect(searchObj.data.query).toBe("level = 'error'");
      expect(visualize().props("visualizeChartData")).toEqual(chart);
    });
  });
});

describe("Logs Index: Visualize deep link", { timeout: 30000 }, () => {
  it("mounts the Visualize view at once when the page opens in Visualize", async () => {
    searchState().searchObj.meta.logsVisualizeToggle = "visualize";
    const wrapper = await mountIndex();
    await vi.dynamicImportSettled();
    await flushPromises();

    expect(wrapper.vm.visualizeMounted).toBe(true);
    expect(wrapper.findComponent({ name: "VisualizeLogsQuery" }).exists()).toBe(true);
    wrapper.unmount();
    vi.restoreAllMocks();
  });
});

describe("Logs Index: anomaly deep link", { timeout: 30000 }, () => {
  it("shows the anomaly banner when the page opens from an anomaly link", async () => {
    const linkRouter = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/logs", name: "logs", component: { template: "<div />" } }],
    });
    await linkRouter.push({ path: "/logs", query: { from_anomaly: "an-1" } });
    (store.state as any).logs = { isInitialized: true, logs: {} };
    vi.spyOn(store, "dispatch").mockResolvedValue(undefined as any);
    const wrapper: any = mount(Index, {
      attachTo: "#app",
      global: {
        provide: { store },
        plugins: [i18n, linkRouter],
      },
    });
    await flushPromises();
    await vi.dynamicImportSettled();
    await flushPromises();

    expect(wrapper.findComponent({ name: "AnomalyOriginBanner" }).exists()).toBe(true);
    expect(wrapper.find('[data-test="logs-anomaly-origin-banner"]').exists()).toBe(true);

    // The banner follows the address bar after the page opened.
    await linkRouter.replace({ path: "/logs", query: {} });
    await flushPromises();
    expect(wrapper.findComponent({ name: "AnomalyOriginBanner" }).exists()).toBe(false);
    await linkRouter.replace({ path: "/logs", query: { from_anomaly: "an-2" } });
    await flushPromises();
    expect(wrapper.findComponent({ name: "AnomalyOriginBanner" }).exists()).toBe(true);
    wrapper.unmount();
    vi.restoreAllMocks();
  });
});
