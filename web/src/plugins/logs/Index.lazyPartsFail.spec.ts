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

import { describe, expect, it, vi, afterEach } from "vitest";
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

const chunk = vi.hoisted(() => ({ fail: true }));
const partRetry = vi.hoisted(() => ({ failed: vi.fn(), retry: vi.fn() }));
vi.mock("@/utils/lazyPartRetry", () => ({ lazyPartRetry: () => partRetry }));

vi.mock("@/components/ingestion/FirstDataPanel.vue", () => {
  if (chunk.fail) throw new Error("chunk failed");
  return {
    __esModule: true,
    default: { name: "FirstDataPanel", template: '<div data-test="first-data-loaded" />' },
  };
});

vi.mock("@/plugins/logs/VisualizeLogsQuery.vue", () => {
  if (chunk.fail) throw new Error("chunk failed");
  return {
    __esModule: true,
    default: { name: "VisualizeLogsQuery", template: '<div data-test="visualize-loaded" />' },
  };
});

vi.mock("@/components/alerts/AnomalyOriginBanner.vue", () => {
  if (chunk.fail) throw new Error("chunk failed");
  return {
    __esModule: true,
    default: {
      name: "AnomalyOriginBanner",
      template: '<div class="banner-loaded" />',
    },
  };
});

vi.mock("@/composables/useLogs/usePatterns", () => ({
  default: () => ({
    extractPatterns: vi.fn().mockResolvedValue(undefined),
    patternsState: { value: { patterns: null, loading: false, error: null, lastQuery: null } },
  }),
  patternsState: { value: { patterns: null, loading: false, error: null, lastQuery: null } },
}));

const node = document.createElement("div");
node.setAttribute("id", "app");
document.body.appendChild(node);

describe("Logs Index: a lazy part that fails to load", { timeout: 30000 }, () => {
  let wrapper: any;

  afterEach(() => {
    chunk.fail = true;
    wrapper?.unmount();
    vi.restoreAllMocks();
  });

  it("reports a failed first-data panel to the app error handler and keeps the search bar", async () => {
    (store.state as any).logs = { isInitialized: true, logs: {} };
    vi.spyOn(store, "dispatch").mockResolvedValue(undefined as any);
    const errorHandler = vi.fn();
    wrapper = mount(Index, {
      attachTo: "#app",
      global: { provide: { store }, plugins: [i18n, router], config: { errorHandler } },
    });
    await flushPromises();
    const { searchObj } = wrapper.vm;
    searchObj.meta.logsVisualizeToggle = "logs";
    searchObj.data.stream.streamLists = [];
    searchObj.data.stream.selectedStream = [];
    searchObj.loadingStream = false;
    searchObj.loading = false;
    await flushPromises();

    await vi.waitFor(() =>
      expect(errorHandler.mock.calls.some((c) => c[2] === "async component loader")).toBe(true),
    );
    expect(wrapper.find('[data-test="logs-search-bar-refresh-btn"]').exists()).toBe(true);

    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="logs-first-data-load-error"]').exists()).toBe(true),
    );
    chunk.fail = false;
    await wrapper
      .get('[data-test="logs-first-data-load-error"] [data-test="o2-empty-state-action-retry"]')
      .trigger("click");
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="first-data-loaded"]').exists()).toBe(true),
    );
    expect(wrapper.find('[data-test="logs-first-data-load-error"]').exists()).toBe(false);
  });

  it("reports a failed Visualize view to the app error handler and Search still works", async () => {
    (store.state as any).logs = { isInitialized: true, logs: {} };
    vi.spyOn(store, "dispatch").mockResolvedValue(undefined as any);
    const errorHandler = vi.fn();
    wrapper = mount(Index, {
      attachTo: "#app",
      global: { provide: { store }, plugins: [i18n, router], config: { errorHandler } },
    });
    await flushPromises();
    const { searchObj } = wrapper.vm;
    searchObj.meta.logsVisualizeToggle = "logs";
    searchObj.data.stream.streamLists = [{ label: "app_logs", value: "app_logs" }];
    searchObj.loadingStream = false;
    searchObj.loading = false;
    await flushPromises();
    await vi.dynamicImportSettled();
    errorHandler.mockClear();

    const loadingState = wrapper.vm.$.provides.variablesAndPanelsDataLoadingState;
    loadingState.fieldsExtractionLoading = true;
    searchObj.meta.logsVisualizeToggle = "visualize";
    await flushPromises();

    await vi.waitFor(() =>
      expect(errorHandler.mock.calls.some((c) => c[2] === "async component loader")).toBe(true),
    );
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="logs-visualize-load-error"]').exists()).toBe(true),
    );
    expect(loadingState.fieldsExtractionLoading).toBe(false);

    // A second failure counts against the same part, which then reloads the page.
    const retryButton =
      '[data-test="logs-visualize-load-error"] [data-test="o2-empty-state-action-retry"]';
    partRetry.failed.mockClear();
    await wrapper.get(retryButton).trigger("click");
    await vi.waitFor(() => expect(partRetry.failed).toHaveBeenCalled());
    expect(partRetry.retry).toHaveBeenLastCalledWith(partRetry.failed.mock.calls[0][0]);
    await vi.waitFor(() => expect(wrapper.find(retryButton).exists()).toBe(true));
    chunk.fail = false;
    await wrapper
      .get('[data-test="logs-visualize-load-error"] [data-test="o2-empty-state-action-retry"]')
      .trigger("click");
    expect(wrapper.find('[data-test="chart-placeholder"]').exists()).toBe(true);
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="visualize-loaded"]').exists()).toBe(true),
    );

    searchObj.meta.logsVisualizeToggle = "logs";
    await flushPromises();
    expect(wrapper.find('[data-test="logs-search-bar-refresh-btn"]').exists()).toBe(true);
    expect(searchObj.meta.logsVisualizeToggle).toBe("logs");
  });

  it("reports a failed anomaly banner to the app error handler and keeps the search bar", async () => {
    const linkRouter = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/logs", name: "logs", component: { template: "<div />" } }],
    });
    await linkRouter.push({ path: "/logs", query: { from_anomaly: "an-1" } });
    (store.state as any).logs = { isInitialized: true, logs: {} };
    vi.spyOn(store, "dispatch").mockResolvedValue(undefined as any);
    const errorHandler = vi.fn();
    wrapper = mount(Index, {
      attachTo: "#app",
      global: { provide: { store }, plugins: [i18n, linkRouter], config: { errorHandler } },
    });
    await flushPromises();

    await vi.waitFor(() =>
      expect(
        errorHandler.mock.calls.some(
          (c) =>
            c[2] === "async component loader" &&
            c[1]?.$attrs?.["data-test"] === "logs-anomaly-origin-banner",
        ),
      ).toBe(true),
    );
    expect(wrapper.find('[data-test="logs-search-bar-refresh-btn"]').exists()).toBe(true);

    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="logs-anomaly-origin-load-error"]').exists()).toBe(true),
    );
    chunk.fail = false;
    await wrapper
      .get('[data-test="logs-anomaly-origin-load-error"] [data-test="o2-empty-state-action-retry"]')
      .trigger("click");
    await vi.waitFor(() => expect(wrapper.find(".banner-loaded").exists()).toBe(true));
    expect(wrapper.find('[data-test="logs-anomaly-origin-load-error"]').exists()).toBe(false);
  });
});
