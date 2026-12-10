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

vi.mock("@/components/ingestion/FirstDataPanel.vue", () => {
  throw new Error("chunk failed");
});

vi.mock("@/plugins/logs/VisualizeLogsQuery.vue", () => {
  throw new Error("chunk failed");
});

vi.mock("@/components/alerts/AnomalyOriginBanner.vue", () => {
  throw new Error("chunk failed");
});

vi.mock("@/plugins/logs/LogsErrorState.vue", () => {
  throw new Error("chunk failed");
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

    searchObj.meta.logsVisualizeToggle = "visualize";
    await flushPromises();

    await vi.waitFor(() =>
      expect(errorHandler.mock.calls.some((c) => c[2] === "async component loader")).toBe(true),
    );
    searchObj.meta.logsVisualizeToggle = "logs";
    await flushPromises();
    expect(wrapper.find('[data-test="logs-search-bar-refresh-btn"]').exists()).toBe(true);
    expect(searchObj.meta.logsVisualizeToggle).toBe("logs");
  });

  it("reports a failed error view to the app error handler and the search bar still works", async () => {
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
    searchObj.data.stream.selectedStream = ["app_logs"];
    searchObj.loadingStream = false;
    searchObj.loading = false;
    searchObj.data.errorMsg = "";
    await flushPromises();
    expect(wrapper.find('[data-test="logs-search-error-state"]').exists()).toBe(false);
    errorHandler.mockClear();

    searchObj.data.errorMsg = "Search field not found: nosuchfield";
    await flushPromises();

    await vi.waitFor(() =>
      expect(errorHandler.mock.calls.some((c) => c[2] === "async component loader")).toBe(true),
    );
    expect(wrapper.find('[data-test="logs-search-error-state"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="logs-search-bar-refresh-btn"]').exists()).toBe(true);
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
  });
});
